#!/usr/bin/env node
/**
 * ADR-039 rail-B rolling reference sweep: compares original game pages
 * (`url`) against audit-adapted pages (`auditUrl`) from `games.json` with a
 * Playwright-driven Chromium and produces a structured JSON + Markdown bug
 * list report.
 *
 * Evidence policy:
 *   - `windowValid` is ALWAYS `false` and `evidenceLayer` is always
 *     `'reference-sweep-nonexclusive'`. Pass flags are informational reference
 *     comparisons only and never promote a run to a formal M1/M2 clean-window
 *     gate (`windowValid=true`).
 *   - Missing `auditUrl` is NEVER silently replaced by `url`. It is recorded
 *     explicitly as `{ id, skipped: 'no-auditUrl', ... }` unless the caller
 *     explicitly supplies an `auditBaseUrl` override.
 *   - Thresholds are never silently relaxed: unknown threshold keys or invalid
 *     values throw before browser launch, and omitted keys keep
 *     `DEFAULT_THRESHOLDS`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { computeVisualDiff, buildAmplifiedDiffImage, encodeImagePng } from './diff.mjs';
import { loadPlaywright, resolveChromeExecutable } from '../m0b/lib/playwright-resolver.mjs';

const DEFAULT_BASE_URL = 'https://fzcpp.github.io/lowpoly-game/';
const DEFAULT_OUT_DIR = 'out/trackb-sweep';
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_DEVICE_SCALE_FACTOR = 1;
const DEFAULT_SETTLE_MS = 1500;
const DEFAULT_GOTO_TIMEOUT_MS = 30000;
const MAX_BOXES_PER_PAGE = 200;

const DEFAULT_THRESHOLDS = Object.freeze({
  maxDiffRatio: 0.01,
  maxInkLikeDiffRatio: 0.15,
  maxBoxDeltaPx: 0.5,
  maxBlankRatio: 0.995,
});

const THRESHOLD_RULES = Object.freeze({
  maxDiffRatio: { min: 0, max: 1 },
  maxInkLikeDiffRatio: { min: 0, max: 1 },
  maxBoxDeltaPx: { min: 0, max: Number.POSITIVE_INFINITY },
  maxBlankRatio: { min: 0, max: 1 },
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ensureTrailingSlash(url) {
  const text = String(url || DEFAULT_BASE_URL);
  return text.endsWith('/') ? text : `${text}/`;
}

function inputError(message) {
  const err = new Error(message);
  err.code = 'SWEEP_INPUT_ERROR';
  return err;
}

function resolveThresholds(rawThresholds) {
  if (rawThresholds === undefined || rawThresholds === null) return { ...DEFAULT_THRESHOLDS };
  if (!isPlainObject(rawThresholds)) {
    throw inputError('thresholds must be a plain object');
  }
  const merged = { ...DEFAULT_THRESHOLDS };
  for (const [key, value] of Object.entries(rawThresholds)) {
    if (!Object.prototype.hasOwnProperty.call(THRESHOLD_RULES, key)) {
      throw inputError(`unknown threshold key: ${key}`);
    }
    const rule = THRESHOLD_RULES[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < rule.min || value > rule.max) {
      throw inputError(`threshold ${key} must be a finite number in [${rule.min}, ${rule.max === Infinity ? 'Infinity' : rule.max}], got ${String(value)}`);
    }
    merged[key] = value;
  }
  return merged;
}

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Pure pass/fail evaluation for one non-skipped game entry against resolved
 * (or partial) thresholds. Fails closed (`pass: false` with explicit
 * `passReasons`) on: capture failure, unmeasured/null diffRatio /
 * inkLikeDiffRatio / maxBoxDeltaPx, any diffRatio/inkLike/box delta over
 * threshold, non-zero `boxCountDelta`/`countDelta` (or explicit
 * `matchedCount === 0`), any `originalPageErrors > 0` or `auditPageErrors > 0`,
 * and blank `auditBlankRatio > maxBlankRatio`. Skipped entries return
 * `pass: null` with a `skipped: ...` reason (summary-level `pass` is `false`
 * whenever any game is skipped or not `pass === true`).
 */
function evaluatePassFields(entry, thresholds) {
  const th = resolveThresholds(thresholds);
  const e = isPlainObject(entry) ? entry : {};
  const reasons = [];
  if (e.skipped) {
    return { pass: null, passReasons: [`skipped: ${e.skipped}`] };
  }
  if (e.ok !== true) {
    return { pass: false, passReasons: [`capture failed: ${e.error || 'unknown error'}`] };
  }
  if (isPositiveFiniteNumber(e.diffRatio)) {
    if (e.diffRatio > th.maxDiffRatio) reasons.push(`diffRatio ${e.diffRatio} > ${th.maxDiffRatio}`);
  } else {
    reasons.push('unmeasured-diffRatio');
  }
  if (isPositiveFiniteNumber(e.inkLikeDiffRatio)) {
    if (e.inkLikeDiffRatio > th.maxInkLikeDiffRatio) {
      reasons.push(`inkLikeDiffRatio ${e.inkLikeDiffRatio} > ${th.maxInkLikeDiffRatio}`);
    }
  } else {
    reasons.push('unmeasured-inkLikeDiffRatio');
  }
  if (isPositiveFiniteNumber(e.maxBoxDeltaPx)) {
    if (e.maxBoxDeltaPx > th.maxBoxDeltaPx) reasons.push(`maxBoxDeltaPx ${e.maxBoxDeltaPx} > ${th.maxBoxDeltaPx}`);
  } else {
    reasons.push('unmeasured-maxBoxDeltaPx');
  }

  const rawCountDelta = e.boxCountDelta !== undefined && e.boxCountDelta !== null
    ? e.boxCountDelta
    : (e.countDelta !== undefined && e.countDelta !== null
      ? e.countDelta
      : (e.boxDelta && typeof e.boxDelta.countDelta === 'number' ? e.boxDelta.countDelta : null));
  if (rawCountDelta !== null && rawCountDelta !== undefined && Number.isFinite(rawCountDelta) && rawCountDelta !== 0) {
    reasons.push(`box-count-mismatch: countDelta=${rawCountDelta}`);
  }
  const matched = e.matchedCount !== undefined && e.matchedCount !== null
    ? e.matchedCount
    : (e.boxDelta && typeof e.boxDelta.matchedCount === 'number' ? e.boxDelta.matchedCount : undefined);
  if (matched === 0) {
    reasons.push('box-count-mismatch: matchedCount=0 (no matched visible boxes)');
  }

  if (typeof e.originalPageErrors === 'number' && Number.isFinite(e.originalPageErrors) && e.originalPageErrors > 0) {
    reasons.push(`originalPageErrors=${e.originalPageErrors}`);
  }
  if (typeof e.auditPageErrors === 'number' && Number.isFinite(e.auditPageErrors) && e.auditPageErrors > 0) {
    reasons.push(`auditPageErrors=${e.auditPageErrors}`);
  }
  if (isPositiveFiniteNumber(e.auditBlankRatio) && e.auditBlankRatio > th.maxBlankRatio) {
    reasons.push(`auditBlankRatio ${e.auditBlankRatio} > ${th.maxBlankRatio} (blank page suspect)`);
  }
  return { pass: reasons.length === 0, passReasons: reasons };
}

/**
 * Build sweep targets from a `games.json` array or `{ games: [...] }` object.
 * Relative `url` / `auditUrl` resolve against `options.baseUrl` via `new URL`
 * with `ensureTrailingSlash(baseUrl)` normalization. `options.onlyIds`
 * (optional array) filters by exact game id. `auditUrl` is `null` when absent
 * unless `options.auditBaseUrl` is explicitly passed (explicit override only).
 * Throws `SWEEP_INPUT_ERROR` on invalid `baseUrl`/`auditBaseUrl` even for an
 * empty games list, and on an empty resolved target list unless
 * `options.allowEmpty === true`.
 */
function buildGameTargets(gamesJson, options) {
  const opts = isPlainObject(options) ? options : {};
  const rawBase = opts.baseUrl !== undefined && opts.baseUrl !== null ? String(opts.baseUrl) : DEFAULT_BASE_URL;
  const baseUrl = ensureTrailingSlash(rawBase);
  try {
    new URL(baseUrl);
  } catch {
    throw inputError(`invalid baseUrl: ${JSON.stringify(rawBase)}`);
  }
  let auditBaseUrl = null;
  if (opts.auditBaseUrl !== undefined && opts.auditBaseUrl !== null) {
    auditBaseUrl = ensureTrailingSlash(String(opts.auditBaseUrl));
    try {
      new URL(auditBaseUrl);
    } catch {
      throw inputError(`invalid auditBaseUrl: ${JSON.stringify(opts.auditBaseUrl)}`);
    }
  }
  const list = Array.isArray(gamesJson)
    ? gamesJson
    : (isPlainObject(gamesJson) && Array.isArray(gamesJson.games) ? gamesJson.games : []);

  if (opts.onlyIds !== undefined && opts.onlyIds !== null && !Array.isArray(opts.onlyIds)) {
    throw inputError('options.onlyIds must be an array when provided');
  }
  const onlySet = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds.map((id) => String(id))) : null;

  const targets = [];
  for (const raw of list) {
    if (!isPlainObject(raw) || raw.id === undefined || raw.id === null || String(raw.id) === '') continue;
    const id = String(raw.id);
    if (onlySet && !onlySet.has(id)) continue;
    const title = raw.title !== undefined && raw.title !== null ? String(raw.title) : id;
    let originalUrl = null;
    let auditUrl = null;
    try {
      originalUrl = raw.url ? new URL(String(raw.url), baseUrl).href : null;
      auditUrl = raw.auditUrl ? new URL(String(raw.auditUrl), baseUrl).href : null;
    } catch (err) {
      throw inputError(`invalid url/auditUrl for game ${id}: ${String(err && err.message ? err.message : err)}`);
    }
    if (!auditUrl && auditBaseUrl) {
      auditUrl = new URL(`${encodeURIComponent(id)}/index.html`, auditBaseUrl).href;
    }
    targets.push({ id, title, originalUrl, auditUrl });
  }
  let finalTargets = targets;
  if (opts.maxGames !== undefined && opts.maxGames !== null) {
    const maxGames = Number(opts.maxGames);
    if (!Number.isInteger(maxGames) || maxGames < 0) {
      throw inputError(`maxGames must be a non-negative integer, got ${String(opts.maxGames)}`);
    }
    finalTargets = targets.slice(0, maxGames);
  }
  if (finalTargets.length === 0 && opts.allowEmpty !== true) {
    throw inputError('no game targets resolved (empty games.json, non-matching onlyIds, or maxGames=0)');
  }
  return finalTargets;
}

function boxCoordOrNull(value) {
  if (value === undefined || value === null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function extractBoxRect(box) {
  if (!box || typeof box !== 'object' || Array.isArray(box)) return null;
  const x = boxCoordOrNull(box.x !== undefined ? box.x : box.left);
  const y = boxCoordOrNull(box.y !== undefined ? box.y : box.top);
  const w = boxCoordOrNull(box.w !== undefined ? box.w : box.width);
  const h = boxCoordOrNull(box.h !== undefined ? box.h : box.height);
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w, h };
}

function isBoxVisible(box) {
  if (!box || typeof box !== 'object' || Array.isArray(box)) return false;
  if (box.visible === false || box.hidden === true || box.display === 'none' || box.visibility === 'hidden') {
    return false;
  }
  const rect = extractBoxRect(box);
  if (!rect) return false;
  return rect.w > 0 && rect.h > 0;
}

/**
 * Compare visible boxes matched BY INDEX after filtering to visible boxes
 * with finite numeric x/y/w/h and positive w/h (drops null/non-objects,
 * `visible:false`, `hidden:true`, `display:'none'`, `visibility:'hidden'`,
 * non-finite/non-numeric x/y/w/h such as 'abc'/undefined/NaN/Infinity, and
 * non-positive `w` or `h` — malformed coordinates are NEVER coerced to 0).
 *
 * - `countDelta` = `auditCount - originalCount` (signed visible count delta).
 * - `matchedCount` = `min(originalCount, auditCount)`.
 * - `maxDx/maxDy/maxDw/maxDh` = max absolute position/size delta across the
 *   `matchedCount` index-aligned pairs; `maxAbsDeltaPx` = max of those four.
 * - Empty arrays or zero matched pairs: `matchedCount = 0`, `countDelta` still
 *   reflects list sizes, and all delta magnitudes are `null` (NEVER `NaN`,
 *   never fabricated `0` for an unmeasured comparison).
 */
function compareBoxLists(originalBoxes, auditBoxes) {
  const orig = (Array.isArray(originalBoxes) ? originalBoxes : []).filter(isBoxVisible).map(extractBoxRect);
  const audit = (Array.isArray(auditBoxes) ? auditBoxes : []).filter(isBoxVisible).map(extractBoxRect);
  const matchedCount = Math.min(orig.length, audit.length);
  const countDelta = audit.length - orig.length;
  if (matchedCount === 0) {
    return {
      originalCount: orig.length,
      auditCount: audit.length,
      countDelta,
      matchedCount: 0,
      maxDx: null,
      maxDy: null,
      maxDw: null,
      maxDh: null,
      maxAbsDeltaPx: null,
    };
  }
  let maxDx = 0;
  let maxDy = 0;
  let maxDw = 0;
  let maxDh = 0;
  for (let i = 0; i < matchedCount; i += 1) {
    const a = orig[i];
    const b = audit[i];
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    const dw = Math.abs(b.w - a.w);
    const dh = Math.abs(b.h - a.h);
    if (dx > maxDx) maxDx = dx;
    if (dy > maxDy) maxDy = dy;
    if (dw > maxDw) maxDw = dw;
    if (dh > maxDh) maxDh = dh;
  }
  return {
    originalCount: orig.length,
    auditCount: audit.length,
    countDelta,
    matchedCount,
    maxDx,
    maxDy,
    maxDw,
    maxDh,
    maxAbsDeltaPx: Math.max(maxDx, maxDy, maxDw, maxDh),
  };
}

function nullableNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeResultEntry(raw, thresholds) {
  const r = isPlainObject(raw) ? raw : {};
  const boxCountDelta = r.boxCountDelta !== undefined && r.boxCountDelta !== null
    ? (Number.isFinite(Number(r.boxCountDelta)) ? Number(r.boxCountDelta) : null)
    : (r.countDelta !== undefined && r.countDelta !== null
      ? (Number.isFinite(Number(r.countDelta)) ? Number(r.countDelta) : null)
      : (r.boxDelta && typeof r.boxDelta.countDelta === 'number' ? r.boxDelta.countDelta : null));
  const matchedCount = r.matchedCount !== undefined && r.matchedCount !== null
    ? (Number.isFinite(Number(r.matchedCount)) ? Number(r.matchedCount) : null)
    : (r.boxDelta && typeof r.boxDelta.matchedCount === 'number' ? r.boxDelta.matchedCount : null);
  const entry = {
    ...r,
    id: r.id !== undefined && r.id !== null ? String(r.id) : 'unknown',
    ok: r.ok === true,
    diffRatio: nullableNumber(r.diffRatio),
    inkLikeDiffRatio: nullableNumber(r.inkLikeDiffRatio),
    maxBoxDeltaPx: nullableNumber(r.maxBoxDeltaPx),
    boxCountDelta,
    matchedCount,
    originalPageErrors: r.originalPageErrors === null || r.originalPageErrors === undefined
      ? null
      : (Number.isFinite(Number(r.originalPageErrors)) ? Number(r.originalPageErrors) : null),
    auditPageErrors: r.auditPageErrors === null || r.auditPageErrors === undefined
      ? null
      : (Number.isFinite(Number(r.auditPageErrors)) ? Number(r.auditPageErrors) : null),
    originalBlankRatio: nullableNumber(r.originalBlankRatio),
    auditBlankRatio: nullableNumber(r.auditBlankRatio),
    notes: Array.isArray(r.notes) ? r.notes.slice() : (r.notes ? [String(r.notes)] : []),
  };
  if (r.skipped) entry.skipped = r.skipped;
  if (r.error !== undefined) entry.error = r.error;
  const verdict = evaluatePassFields(entry, thresholds);
  entry.pass = verdict.pass;
  entry.passReasons = verdict.passReasons;
  return entry;
}

/**
 * Aggregate per-game results into a reference sweep summary. Always returns
 * `windowValid: false` and `evidenceLayer: 'reference-sweep-nonexclusive'`.
 * `games` preserves input order and carries every required per-game field.
 * `comparedCount` = number of non-skipped games actually compared (`ok === true`);
 * `failedCount` = non-skipped games that failed capture (`ok !== true`, non-skipped).
 * Summary-level `pass` is `true` ONLY when `failedCount === 0`,
 * `comparedCount > 0`, `skippedCount === 0`, and every game has `pass === true`
 * (which itself requires 0 original/audit pageErrors and measured in-threshold
 * diffs/boxes); otherwise `pass` is `false`. `windowValid` stays `false` always.
 */
function summarizeSweepResults(results, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const thresholds = resolveThresholds(opts.thresholds);
  const list = Array.isArray(results) ? results : [];
  const games = list.map((entry) => normalizeResultEntry(entry, thresholds));
  let comparedCount = 0;
  let failedCount = 0;
  let passCount = 0;
  let skippedCount = 0;
  for (const game of games) {
    if (game.skipped) {
      skippedCount += 1;
      continue;
    }
    if (game.ok === true) {
      comparedCount += 1;
      if (game.pass === true) passCount += 1;
    } else {
      failedCount += 1;
    }
  }
  const pass = failedCount === 0
    && comparedCount > 0
    && skippedCount === 0
    && games.length > 0
    && games.every((g) => g.pass === true);
  return {
    windowValid: false,
    evidenceLayer: 'reference-sweep-nonexclusive',
    pass,
    totalGames: games.length,
    comparedCount,
    failedCount,
    passCount,
    skippedCount,
    games,
  };
}

/**
 * Pure blank-ratio sampler classifier (exported for unit tests, also inlined
 * in spirit by `collectPageSnapshot`'s self-contained DOM sampler).
 * Given sample point descriptors `{ bgColor, text, tag, hasBorder, hasImage }`,
 * counts a point as non-white ink ONLY when:
 *   - the effective (already ancestor-walked) background color parses to a
 *     non-transparent (`alpha >= 0.05`) color whose r/g/b are NOT all >= 245;
 *   - OR non-empty text is present at the point;
 *   - OR a visible non-white border / background-image (`url(...)`, gradient)
 *     is present.
 * Bare `<canvas>`/`<svg>` tags with no non-white background/border/image do NOT
 * count as ink on their own (avoids false non-blank on failed renders).
 * Returns `{ nonWhite, samples, nonWhiteSampleRatio, blankRatio }` with
 * `null` ratios when `samples === 0`.
 */
function parseCssColorRgba(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim().toLowerCase();
  if (!s || s === 'transparent' || s === 'none') return null;
  const m = /^rgba?\(\s*([0-9.]+%?)\s*[, ]\s*([0-9.]+%?)\s*[, ]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(s);
  if (!m) return null;
  const channel = (raw) => {
    const val = raw.endsWith('%') ? parseFloat(raw) * 2.55 : parseFloat(raw);
    return Number.isFinite(val) ? Math.max(0, Math.min(255, val)) : 0;
  };
  let alpha = 1;
  if (m[4] !== undefined) {
    alpha = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    if (!Number.isFinite(alpha)) alpha = 1;
  }
  return { r: channel(m[1]), g: channel(m[2]), b: channel(m[3]), a: alpha };
}

function classifyBlankSamples(points) {
  const list = Array.isArray(points) ? points : [];
  let nonWhite = 0;
  for (const pt of list) {
    const p = isPlainObject(pt) ? pt : {};
    const bg = parseCssColorRgba(p.bgColor || p.effectiveBgColor);
    const hasOpaqueInkBg = Boolean(bg && bg.a >= 0.05 && !(bg.r >= 245 && bg.g >= 245 && bg.b >= 245));
    const hasText = typeof p.text === 'string' && p.text.trim().length > 0;
    const border = parseCssColorRgba(p.borderColor);
    const hasInkBorder = p.hasBorder === true || Boolean(
      border && border.a >= 0.05 && !(border.r >= 245 && border.g >= 245 && border.b >= 245),
    );
    const hasImage = p.hasImage === true;
    if (hasOpaqueInkBg || hasText || hasInkBorder || hasImage) nonWhite += 1;
  }
  const samples = list.length;
  const ratio = samples > 0 ? nonWhite / samples : null;
  return {
    nonWhite,
    samples,
    nonWhiteSampleRatio: ratio,
    blankRatio: ratio === null ? null : Math.min(1, Math.max(0, 1 - ratio)),
  };
}

function collectPageSnapshot(maxBoxes) {
  var limit = typeof maxBoxes === 'number' && maxBoxes > 0 ? maxBoxes : 200;
  function parseRgba(text) {
    if (!text || typeof text !== 'string') return null;
    var s = text.trim().toLowerCase();
    if (!s || s === 'transparent' || s === 'none') return null;
    var m = s.match(/^rgba?\(\s*([0-9.]+%?)\s*[, ]\s*([0-9.]+%?)\s*[, ]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/);
    if (!m) return null;
    function ch(v) {
      var n = v.slice(-1) === '%' ? parseFloat(v) * 2.55 : parseFloat(v);
      return isFinite(n) ? Math.max(0, Math.min(255, n)) : 0;
    }
    var a = 1;
    if (m[4] !== undefined) {
      a = m[4].slice(-1) === '%' ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (!isFinite(a)) a = 1;
    }
    return { r: ch(m[1]), g: ch(m[2]), b: ch(m[3]), a: a };
  }
  function isInkBg(c) {
    return Boolean(c && c.a >= 0.05 && !(c.r >= 245 && c.g >= 245 && c.b >= 245));
  }
  function effectiveBgInk(el) {
    var node = el;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 40) {
      var cs = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (cs) {
        var bg = parseRgba(cs.backgroundColor);
        if (isInkBg(bg)) return true;
        var bgImg = cs.backgroundImage ? String(cs.backgroundImage) : '';
        if (bgImg && bgImg !== 'none') return true;
      }
      if (node === document.body || node === document.documentElement) break;
      node = node.parentElement;
      depth++;
    }
    return false;
  }

  var boxes = [];
  var els = document.querySelectorAll('body *');
  var vw = window.innerWidth || 0;
  var vh = window.innerHeight || 0;
  for (var i = 0; i < els.length && boxes.length < limit; i++) {
    var el = els[i];
    var tag = String(el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'link' || tag === 'meta' || tag === 'noscript' || tag === 'head') {
      continue;
    }
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) continue;
    var r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) continue;
    if (r.bottom < 0 || r.right < 0 || (vw > 0 && r.top > vh) || (vw > 0 && r.left > vw)) continue;
    boxes.push({
      tag: tag,
      x: Math.round(r.left * 100) / 100,
      y: Math.round(r.top * 100) / 100,
      w: Math.round(r.width * 100) / 100,
      h: Math.round(r.height * 100) / 100
    });
  }

  var nonWhite = 0;
  var samples = 0;
  var cols = 12;
  var rows = 8;
  for (var gy = 0; gy < rows; gy++) {
    for (var gx = 0; gx < cols; gx++) {
      var px = Math.floor(((gx + 0.5) / cols) * vw);
      var py = Math.floor(((gy + 0.5) / rows) * vh);
      samples++;
      if (vw <= 0 || vh <= 0) continue;
      var hit = document.elementFromPoint(px, py);
      if (!hit) continue;
      var hcs = window.getComputedStyle ? window.getComputedStyle(hit) : null;
      if (hcs && (hcs.display === 'none' || hcs.visibility === 'hidden')) continue;
      var txt = '';
      try {
        txt = (hit.innerText || hit.textContent || '').replace(/\s+/g, ' ').trim();
      } catch (e) {
        txt = '';
      }
      var bTop = parseFloat(hcs && hcs.borderTopWidth ? hcs.borderTopWidth : '0') || 0;
      var bStyle = hcs && hcs.borderTopStyle ? String(hcs.borderTopStyle) : 'none';
      var hasBorder = bTop > 0 && bStyle !== 'none' && bStyle !== 'hidden' && isInkBg(parseRgba(hcs.borderTopColor));
      var hasImg = Boolean(hcs && hcs.backgroundImage && hcs.backgroundImage !== 'none');
      if (effectiveBgInk(hit) || txt.length > 0 || hasBorder || hasImg) {
        nonWhite++;
      }
    }
  }
  var textSample = '';
  try {
    textSample = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch (e) {
    textSample = '';
  }
  return {
    boxes: boxes,
    nonWhiteSampleRatio: samples > 0 ? nonWhite / samples : null,
    textSample: textSample
  };
}

async function closeQuietly(resource) {
  if (!resource || typeof resource.close !== 'function') return;
  try {
    await resource.close();
  } catch {
    // Cleanup is best-effort; primary capture result/error is reported explicitly.
  }
}

async function defaultFetchJson(url) {
  const res = await fetch(url);
  if (!res || !res.ok) {
    const err = new Error(`HTTP ${res ? res.status : 'error'} fetching ${url}`);
    err.code = 'GAMES_JSON_FETCH_FAILED';
    throw err;
  }
  return res.json();
}

function defaultComputeImageDiff(bufA, bufB) {
  const stats = computeVisualDiff(bufA, bufB);
  const amplified = buildAmplifiedDiffImage(bufA, bufB);
  return {
    diffRatio: stats.diffRatio,
    diffPixels: stats.diffPixels,
    totalPixels: stats.totalPixels,
    inkMass: stats.inkMass,
    inkLikeDiffRatio: stats.inkMass,
    maxChannelDiff: stats.maxChannelDiff,
    diffBoundingBox: stats.diffBoundingBox,
    diffBuffer: encodeImagePng(amplified),
  };
}

function readGitDirPointer(startDir) {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i += 1) {
    const dotGit = path.join(current, '.git');
    if (fs.existsSync(dotGit)) {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) return { mainRoot: current, gitDir: dotGit };
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/i.exec(text);
      if (m) {
        const gitDir = path.resolve(current, m[1].trim());
        const parent = path.basename(path.dirname(gitDir)) === 'worktrees'
          ? path.dirname(path.dirname(gitDir))
          : path.dirname(gitDir);
        return { mainRoot: parent, gitDir };
      }
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  return null;
}

function resolveChromium(playwrightFrom) {
  const errors = [];
  if (playwrightFrom) {
    const from = path.resolve(String(playwrightFrom));
    try {
      return loadPlaywright({ typoraRoot: from }).playwright.chromium;
    } catch (err) {
      errors.push(String(err && err.message ? err.message : err));
    }
    try {
      const req = createRequire(path.join(from, 'package.json'));
      const pw = req('playwright');
      if (pw && pw.chromium) return pw.chromium;
    } catch (err) {
      errors.push(String(err && err.message ? err.message : err));
    }
    throw new Error(`unable to resolve playwright from playwrightFrom=${from}: ${errors.join(' | ')}`);
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(moduleDir, '..', '..');
  const gitInfo = readGitDirPointer(repoRoot);
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(process.env.AUDIT_TYPORA_ROOT);
  candidates.push(path.resolve(repoRoot, 'typora-wt-audit'));
  candidates.push(path.resolve(repoRoot, '..', 'typora-wt-audit'));
  if (gitInfo && gitInfo.mainRoot) candidates.push(path.resolve(gitInfo.mainRoot, 'typora-wt-audit'));

  const tried = new Set();
  for (const candidate of candidates) {
    const root = path.resolve(candidate);
    if (tried.has(root)) continue;
    tried.add(root);
    try {
      return loadPlaywright({ typoraRoot: root }).playwright.chromium;
    } catch (err) {
      errors.push(`${root}: ${String(err && err.message ? err.message : err)}`);
    }
  }
  try {
    const req = createRequire(import.meta.url);
    const pw = req('playwright');
    if (pw && pw.chromium) return pw.chromium;
  } catch (err) {
    errors.push(String(err && err.message ? err.message : err));
  }
  throw new Error(`unable to resolve playwright chromium (pass --playwright-from <dir>): ${errors.join(' | ')}`);
}

async function openPageHandle(browser, contextOptions) {
  if (typeof browser.newContext === 'function') {
    const context = await browser.newContext(contextOptions);
    try {
      const page = typeof context.newPage === 'function'
        ? await context.newPage()
        : await browser.newPage(contextOptions);
      return { page, context };
    } catch (err) {
      await closeQuietly(context);
      throw err;
    }
  }
  if (typeof browser.newPage === 'function') {
    const page = await browser.newPage(contextOptions);
    return { page, context: null };
  }
  throw new Error('browser must expose newContext() or newPage()');
}

async function captureArm(browser, url, settings, meta, armLabel) {
  const contextOptions = {
    viewport: { width: settings.width, height: settings.height },
    deviceScaleFactor: settings.deviceScaleFactor,
  };
  const pageErrors = [];
  const prefix = armLabel === 'original' ? 'original' : 'audit';
  meta[`${prefix}PageErrors`] = 0;
  const handle = await openPageHandle(browser, contextOptions);
  try {
    const page = handle.page;
    if (typeof page.setViewportSize === 'function') {
      await page.setViewportSize({ width: settings.width, height: settings.height });
    }
    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => {
        pageErrors.push(String(err && err.message ? err.message : err));
        meta[`${prefix}PageErrors`] = pageErrors.length;
      });
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: settings.gotoTimeoutMs });
    if (settings.settleMs > 0) {
      await settings.sleep(settings.settleMs);
    }
    const snapshot = await page.evaluate(collectPageSnapshot, MAX_BOXES_PER_PAGE);
    const shot = await page.screenshot({ type: 'png', fullPage: false });
    const snap = isPlainObject(snapshot) ? snapshot : {};
    const nonWhiteRaw = snap.nonWhiteSampleRatio !== undefined ? snap.nonWhiteSampleRatio : snap.nonWhiteRatio;
    const nonWhite = nullableNumber(nonWhiteRaw);
    const blankRatio = nonWhite === null ? null : Math.min(1, Math.max(0, 1 - nonWhite));
    meta[`${prefix}BlankRatio`] = blankRatio;
    return {
      screenshot: shot,
      boxes: Array.isArray(snap.boxes) ? snap.boxes : [],
      nonWhiteSampleRatio: nonWhite,
      blankRatio,
      textSample: typeof snap.textSample === 'string' ? snap.textSample : '',
      pageErrors: pageErrors.slice(),
    };
  } finally {
    await closeQuietly(handle.page);
    await closeQuietly(handle.context);
  }
}

function extractDiffMetrics(rawDiff) {
  const d = isPlainObject(rawDiff) ? rawDiff : {};
  return {
    diffRatio: nullableNumber(d.diffRatio),
    diffPixels: d.diffPixels !== undefined && d.diffPixels !== null ? d.diffPixels : null,
    inkLikeDiffRatio: nullableNumber(
      d.inkLikeDiffRatio !== undefined ? d.inkLikeDiffRatio
        : (d.inkMassLike !== undefined ? d.inkMassLike : d.inkMass),
    ),
    diffBuffer: d.diffBuffer !== undefined ? d.diffBuffer : null,
  };
}

function normalizeDiffBuffer(diffBuffer) {
  if (diffBuffer === null || diffBuffer === undefined) return null;
  if (diffBuffer instanceof Uint8Array || Buffer.isBuffer(diffBuffer)) return diffBuffer;
  if (diffBuffer instanceof ArrayBuffer) return Buffer.from(diffBuffer);
  if (isPlainObject(diffBuffer) && diffBuffer.data && diffBuffer.width && diffBuffer.height) {
    return encodeImagePng(diffBuffer);
  }
  return null;
}

function fmtCell(value, digits = 4) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' && Number.isFinite(value)) return Number(value.toFixed(digits)).toString();
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderMarkdown(report, meta) {
  const lines = [];
  lines.push('# TRACKB-SWEEP (ADR-039 rail B reference pixel/box sweep)');
  lines.push('');
  lines.push(`- windowValid: \`${report.windowValid}\` (non-exclusive reference window; pass flags informational only)`);
  lines.push(`- evidenceLayer: \`${report.evidenceLayer}\``);
  lines.push(`- summary pass: \`${report.pass}\` (overall gate boolean, informational reference only since windowValid=false)`);
  lines.push(`- totalGames: ${report.totalGames} | comparedCount: ${report.comparedCount} | failedCount: ${report.failedCount} | passCount: ${report.passCount} | skippedCount: ${report.skippedCount}`);
  lines.push(`- baseUrl: \`${meta.baseUrl}\``);
  lines.push(`- viewport: \`${meta.viewport.width}x${meta.viewport.height}\` @ deviceScaleFactor=${meta.deviceScaleFactor}, settleMs=${meta.settleMs}`);
  lines.push(`- thresholds (informational, never relaxed silently): \`${JSON.stringify(meta.thresholds)}\``);
  lines.push('');
  lines.push('Box matching rule: match visible boxes by index after filtering visible boxes; `maxBoxDeltaPx` is the max abs x/y/w/h delta over matched pairs (`null` when `matchedCount=0`); `blankRatio = 1 - nonWhiteSampleRatio`.');
  lines.push('');
  lines.push('| Game | diffRatio | inkLikeDiffRatio | maxBoxDeltaPx | origPageErrors | auditPageErrors | origBlankRatio | auditBlankRatio | Pass | Status / Notes |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const g of report.games) {
    let status = g.pass ? 'pass' : 'diff/fail';
    if (g.skipped) status = `skipped: ${g.skipped}`;
    else if (!g.ok) status = `error: ${g.error || 'unknown'}`;
    const extra = [];
    if (Array.isArray(g.passReasons) && g.passReasons.length > 0 && g.ok) extra.push(g.passReasons.join('; '));
    if (Array.isArray(g.notes) && g.notes.length > 0) extra.push(g.notes.join('; '));
    if (extra.length > 0) status += ` (${extra.join('; ')})`;
    lines.push([
      `\`${g.id}\``,
      fmtCell(g.diffRatio),
      fmtCell(g.inkLikeDiffRatio),
      fmtCell(g.maxBoxDeltaPx),
      fmtCell(g.originalPageErrors, 0),
      fmtCell(g.auditPageErrors, 0),
      fmtCell(g.originalBlankRatio),
      fmtCell(g.auditBlankRatio),
      g.pass === null ? 'null' : String(g.pass),
      fmtCell(status, 4),
    ].join(' | ').replace(/^/, '| ') + ' |');
  }
  lines.push('');
  return lines.join('\n');
}

function renderConsoleTable(report) {
  const header = 'id | diffRatio | maxBoxDeltaPx | origErr | auditErr | pass | note';
  const lines = [header, '-'.repeat(header.length)];
  for (const g of report.games) {
    let note = '';
    if (g.skipped) note = `skipped:${g.skipped}`;
    else if (!g.ok) note = String(g.error || 'failed').slice(0, 80);
    else if (g.passReasons && g.passReasons.length) note = g.passReasons.join('; ').slice(0, 80);
    else note = 'ok';
    lines.push([
      g.id,
      fmtCell(g.diffRatio),
      fmtCell(g.maxBoxDeltaPx, 2),
      fmtCell(g.originalPageErrors, 0),
      fmtCell(g.auditPageErrors, 0),
      String(g.pass),
      note,
    ].join(' | '));
  }
  return lines.join('\n');
}

async function runGame(target, browser, settings, thresholds, computeImageDiff, outDir) {
  if (!target.auditUrl) {
    return {
      id: target.id,
      title: target.title,
      originalUrl: target.originalUrl,
      auditUrl: null,
      ok: false,
      skipped: 'no-auditUrl',
      pass: null,
      diffRatio: null,
      inkLikeDiffRatio: null,
      maxBoxDeltaPx: null,
      boxCountDelta: null,
      matchedCount: null,
      originalPageErrors: null,
      auditPageErrors: null,
      originalBlankRatio: null,
      auditBlankRatio: null,
      notes: ['game lacks auditUrl in games.json; explicit auditBaseUrl override not set'],
    };
  }

  const meta = {
    originalPageErrors: null,
    auditPageErrors: null,
    originalBlankRatio: null,
    auditBlankRatio: null,
  };
  let stage = 'original';
  try {
    if (!target.originalUrl) {
      const err = new Error('game entry has no url for original arm');
      err.code = 'NO_ORIGINAL_URL';
      throw err;
    }
    const orig = await captureArm(browser, target.originalUrl, settings, meta, 'original');
    stage = 'audit';
    const audit = await captureArm(browser, target.auditUrl, settings, meta, 'audit');
    stage = 'diff';
    const boxDelta = compareBoxLists(orig.boxes, audit.boxes);
    const rawDiff = await computeImageDiff(orig.screenshot, audit.screenshot);
    const diff = extractDiffMetrics(rawDiff);
    if (diff.diffRatio === null) {
      throw new Error('computeImageDiff did not return a finite numeric diffRatio');
    }

    let diffPng = null;
    const diffBytes = normalizeDiffBuffer(diff.diffBuffer);
    if (diffBytes) {
      const diffsDir = path.join(outDir, 'diffs');
      fs.mkdirSync(diffsDir, { recursive: true });
      const safeId = target.id.replace(/[^A-Za-z0-9._-]/g, '_');
      diffPng = `diffs/${safeId}.png`;
      fs.writeFileSync(path.join(outDir, diffPng), diffBytes);
    }

    const notes = [`boxCountDelta=${boxDelta.countDelta} (audit - original visible boxes)`];
    if (boxDelta.countDelta !== 0) notes.push(`visible box count mismatch: countDelta=${boxDelta.countDelta}`);
    if (boxDelta.matchedCount === 0) notes.push('no matched visible boxes (box delta unmeasured)');
    if (orig.pageErrors.length > 0) notes.push(`original pageErrors=${orig.pageErrors.length}`);
    if (audit.pageErrors.length > 0) notes.push(`audit pageErrors=${audit.pageErrors.length}`);
    if (meta.originalBlankRatio !== null && meta.originalBlankRatio > thresholds.maxBlankRatio) {
      notes.push('original-blank-suspect');
    }
    if (meta.auditBlankRatio !== null && meta.auditBlankRatio > thresholds.maxBlankRatio) {
      notes.push('audit-blank-suspect');
    }

    return {
      id: target.id,
      title: target.title,
      originalUrl: target.originalUrl,
      auditUrl: target.auditUrl,
      ok: true,
      diffRatio: diff.diffRatio,
      diffPixels: diff.diffPixels,
      inkLikeDiffRatio: diff.inkLikeDiffRatio,
      maxBoxDeltaPx: boxDelta.maxAbsDeltaPx,
      boxCountDelta: boxDelta.countDelta,
      countDelta: boxDelta.countDelta,
      matchedCount: boxDelta.matchedCount,
      boxDelta,
      originalPageErrors: orig.pageErrors.length,
      auditPageErrors: audit.pageErrors.length,
      originalPageErrorMessages: orig.pageErrors.slice(0, 20),
      auditPageErrorMessages: audit.pageErrors.slice(0, 20),
      originalBlankRatio: orig.blankRatio,
      auditBlankRatio: audit.blankRatio,
      originalTextSample: orig.textSample.slice(0, 200),
      auditTextSample: audit.textSample.slice(0, 200),
      diffPng,
      notes,
    };
  } catch (err) {
    return {
      id: target.id,
      title: target.title,
      originalUrl: target.originalUrl,
      auditUrl: target.auditUrl,
      ok: false,
      pass: false,
      failedArm: stage,
      error: String(err && err.message ? err.message : err),
      code: err && err.code !== undefined && err.code !== null ? err.code : null,
      diffRatio: null,
      inkLikeDiffRatio: null,
      maxBoxDeltaPx: null,
      boxCountDelta: null,
      matchedCount: null,
      originalPageErrors: meta.originalPageErrors,
      auditPageErrors: meta.auditPageErrors,
      originalBlankRatio: meta.originalBlankRatio,
      auditBlankRatio: meta.auditBlankRatio,
      notes: [`failed during ${stage} stage`],
    };
  }
}

/**
 * Run the rolling reference sweep sequentially (one arm page open at a time).
 * `deps` DI: `{ browserFactory, fetchJson, computeImageDiff, sleep }` — when
 * supplied, no Playwright/Chrome/network is needed. Returns the report object
 * (also written to `<outDir>/sweep-report.json` and `<outDir>/TRACKB-SWEEP.md`).
 */
async function runSweep(options, deps) {
  const opts = isPlainObject(options) ? options : {};
  const d = isPlainObject(deps) ? deps : {};
  const baseUrl = ensureTrailingSlash(opts.baseUrl ? String(opts.baseUrl) : DEFAULT_BASE_URL);
  try {
    new URL(baseUrl);
  } catch {
    throw inputError(`invalid baseUrl: ${JSON.stringify(opts.baseUrl)}`);
  }
  if (opts.auditBaseUrl !== undefined && opts.auditBaseUrl !== null) {
    try {
      new URL(ensureTrailingSlash(String(opts.auditBaseUrl)));
    } catch {
      throw inputError(`invalid auditBaseUrl: ${JSON.stringify(opts.auditBaseUrl)}`);
    }
  }
  const thresholds = resolveThresholds(opts.thresholds);
  const viewport = isPlainObject(opts.viewport) ? opts.viewport : {};
  const width = Number.isInteger(viewport.width) && viewport.width > 0 ? viewport.width : DEFAULT_VIEWPORT.width;
  const height = Number.isInteger(viewport.height) && viewport.height > 0 ? viewport.height : DEFAULT_VIEWPORT.height;
  const deviceScaleFactor = typeof opts.deviceScaleFactor === 'number' && Number.isFinite(opts.deviceScaleFactor) && opts.deviceScaleFactor > 0
    ? opts.deviceScaleFactor
    : DEFAULT_DEVICE_SCALE_FACTOR;
  const settleMs = Number.isInteger(opts.settleMs) && opts.settleMs >= 0 ? opts.settleMs : DEFAULT_SETTLE_MS;
  const gotoTimeoutMs = Number.isInteger(opts.gotoTimeoutMs) && opts.gotoTimeoutMs > 0 ? opts.gotoTimeoutMs : DEFAULT_GOTO_TIMEOUT_MS;
  const outDir = path.resolve(opts.outDir ? String(opts.outDir) : DEFAULT_OUT_DIR);
  const sleep = typeof d.sleep === 'function'
    ? d.sleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const fetchJson = typeof d.fetchJson === 'function' ? d.fetchJson : defaultFetchJson;
  const computeImageDiff = typeof d.computeImageDiff === 'function' ? d.computeImageDiff : defaultComputeImageDiff;

  let gamesJson = opts.gamesJson !== undefined ? opts.gamesJson : null;
  if (gamesJson === null && opts.gamesJsonPath) {
    const rawText = fs.readFileSync(path.resolve(String(opts.gamesJsonPath)), 'utf8');
    try {
      gamesJson = JSON.parse(rawText);
    } catch (err) {
      throw inputError(`invalid games.json at ${opts.gamesJsonPath}: ${String(err && err.message ? err.message : err)}`);
    }
  }
  if (gamesJson === null) {
    const gamesUrl = new URL('games.json', ensureTrailingSlash(baseUrl)).href;
    gamesJson = await fetchJson(gamesUrl);
  }

  let targets = buildGameTargets(gamesJson, {
    baseUrl,
    onlyIds: opts.onlyIds,
    auditBaseUrl: opts.auditBaseUrl,
    allowEmpty: opts.allowEmpty === true,
  });
  if (opts.maxGames !== undefined && opts.maxGames !== null) {
    const maxGames = Number(opts.maxGames);
    if (!Number.isInteger(maxGames) || maxGames < 0) {
      throw inputError(`maxGames must be a non-negative integer, got ${String(opts.maxGames)}`);
    }
    targets = targets.slice(0, maxGames);
  }
  if (targets.length === 0 && opts.allowEmpty !== true) {
    throw inputError('resolved game target list is empty (check onlyIds or maxGames)');
  }

  fs.mkdirSync(outDir, { recursive: true });

  const settings = { width, height, deviceScaleFactor, settleMs, gotoTimeoutMs, sleep };
  const headless = opts.headless !== false;
  const args = process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [];
  const chromePath = opts.chromePath
    ? path.resolve(String(opts.chromePath))
    : resolveChromeExecutable(process.env, []);
  const launchOptions = { headless, args };
  if (chromePath) launchOptions.executablePath = chromePath;

  let browser = null;
  const rawResults = [];
  const needsBrowser = targets.some((t) => Boolean(t.auditUrl));
  try {
    if (needsBrowser) {
      browser = typeof d.browserFactory === 'function'
        ? await d.browserFactory(launchOptions)
        : await resolveChromium(opts.playwrightFrom).launch(launchOptions);
      if (!browser) throw new Error('browser launch returned no browser instance');
    }
    for (const target of targets) {
      rawResults.push(await runGame(target, browser, settings, thresholds, computeImageDiff, outDir));
    }
  } finally {
    await closeQuietly(browser);
  }

  const summary = summarizeSweepResults(rawResults, { thresholds });
  const report = {
    ...summary,
    baseUrl,
    viewport: { width, height },
    deviceScaleFactor,
    settleMs,
    thresholds,
  };
  fs.writeFileSync(path.join(outDir, 'sweep-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'TRACKB-SWEEP.md'), renderMarkdown(report, report), 'utf8');
  return report;
}

const HELP_TEXT = `Usage: node tools/air-visual-diff/online-sweep.mjs [options]

ADR-039 rail-B rolling pixel/box reference sweep (original url vs auditUrl).
Always sets windowValid=false (reference-sweep-nonexclusive). Exits 0 on a
completed measurement sweep even when diffs are found, unless --fail-on-diff.

Options:
  --base <url>             Base URL for relative game URLs (default: ${DEFAULT_BASE_URL})
  --games-json <path>      Local games.json path (default: fetch <base>games.json)
  --out <dir>              Output directory (default: ${DEFAULT_OUT_DIR})
  --only <id1,id2>         Comma-separated game ids to sweep
  --width <px>             Viewport width (default: ${DEFAULT_VIEWPORT.width})
  --height <px>            Viewport height (default: ${DEFAULT_VIEWPORT.height})
  --settle-ms <ms>         Post-load settle delay in ms (default: ${DEFAULT_SETTLE_MS})
  --max-games <n>          Cap number of games processed (after --only)
  --chrome <path>          Explicit Chrome/Chromium executable path
  --playwright-from <dir>  Directory to resolve Playwright from (read-only)
  --audit-base <url>       Explicit fallback base for games missing auditUrl
  --headed                 Launch headed Chrome (default: headless)
  --fail-on-diff           Exit 1 if summary pass !== true (failed/empty/skipped/unmeasured)
  --help, -h               Show this help and exit without launching Chrome
`;

function parseCliArgs(argv) {
  const options = { baseUrl: DEFAULT_BASE_URL, outDir: DEFAULT_OUT_DIR, headless: true };
  let failOnDiff = false;
  let help = false;

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return argv[i + 1];
  };
  const parsePositiveInt = (raw, flag) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer, got ${raw}`);
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        help = true;
        break;
      case '--base':
        options.baseUrl = nextValue(i, arg);
        i += 1;
        break;
      case '--games-json':
        options.gamesJsonPath = nextValue(i, arg);
        i += 1;
        break;
      case '--out':
        options.outDir = nextValue(i, arg);
        i += 1;
        break;
      case '--only':
        options.onlyIds = nextValue(i, arg).split(',').map((s) => s.trim()).filter(Boolean);
        i += 1;
        break;
      case '--width':
        options.viewport = { ...(options.viewport || {}), width: parsePositiveInt(nextValue(i, arg), arg) };
        i += 1;
        break;
      case '--height':
        options.viewport = { ...(options.viewport || {}), height: parsePositiveInt(nextValue(i, arg), arg) };
        i += 1;
        break;
      case '--settle-ms': {
        const raw = nextValue(i, arg);
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${arg} must be a non-negative integer, got ${raw}`);
        options.settleMs = n;
        i += 1;
        break;
      }
      case '--max-games':
        options.maxGames = parsePositiveInt(nextValue(i, arg), arg);
        i += 1;
        break;
      case '--chrome':
        options.chromePath = nextValue(i, arg);
        i += 1;
        break;
      case '--playwright-from':
        options.playwrightFrom = nextValue(i, arg);
        i += 1;
        break;
      case '--audit-base':
        options.auditBaseUrl = nextValue(i, arg);
        i += 1;
        break;
      case '--headed':
        options.headless = false;
        break;
      case '--fail-on-diff':
        failOnDiff = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { options, failOnDiff, help };
}

async function mainCli(argv) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`[online-sweep] ${err.message}\n\n${HELP_TEXT}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  try {
    const report = await runSweep(parsed.options, {});
    process.stdout.write(`${renderConsoleTable(report)}\n`);
    process.stdout.write(`\nSummary: pass=${report.pass} total=${report.totalGames} compared=${report.comparedCount} failed=${report.failedCount} passCount=${report.passCount} skipped=${report.skippedCount} windowValid=${report.windowValid}\n`);
    process.stdout.write(`Wrote ${path.join(path.resolve(parsed.options.outDir), 'sweep-report.json')} and TRACKB-SWEEP.md\n`);
    if (parsed.failOnDiff && report.pass !== true) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`[online-sweep] sweep failed: ${String(err && err.stack ? err.stack : err)}\n`);
    const inputCodes = new Set(['SWEEP_INPUT_ERROR', 'ENOENT', 'EISDIR', 'ENOTDIR', 'ERR_INVALID_URL']);
    process.exitCode = err && (inputCodes.has(err.code) || err instanceof SyntaxError) ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  mainCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[online-sweep] fatal: ${String(err && err.message ? err.message : err)}\n`);
    process.exitCode = 1;
  });
}

export {
  buildGameTargets,
  classifyBlankSamples,
  compareBoxLists,
  evaluatePassFields,
  mainCli,
  runSweep,
  summarizeSweepResults,
};
