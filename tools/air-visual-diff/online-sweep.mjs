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

function resolveThresholds(rawThresholds) {
  if (rawThresholds === undefined || rawThresholds === null) return { ...DEFAULT_THRESHOLDS };
  if (!isPlainObject(rawThresholds)) {
    throw new TypeError('thresholds must be a plain object');
  }
  const merged = { ...DEFAULT_THRESHOLDS };
  for (const [key, value] of Object.entries(rawThresholds)) {
    if (!Object.prototype.hasOwnProperty.call(THRESHOLD_RULES, key)) {
      throw new RangeError(`unknown threshold key: ${key}`);
    }
    const rule = THRESHOLD_RULES[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < rule.min || value > rule.max) {
      throw new RangeError(`threshold ${key} must be a finite number in [${rule.min}, ${rule.max === Infinity ? 'Infinity' : rule.max}], got ${String(value)}`);
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Evaluate per-game informational pass criteria against resolved thresholds.
 * Failed/skipped captures never pass. `maxBoxDeltaPx === null` (no matched
 * boxes to compare) is recorded in notes and does not fake a box pass when
 * counts differ, while matching non-null box deltas must be <= limit.
 */
function evaluatePassFields(entry, thresholds) {
  const reasons = [];
  if (entry.skipped) {
    return { pass: null, passReasons: [`skipped: ${entry.skipped}`] };
  }
  if (entry.ok !== true) {
    return { pass: false, passReasons: [`capture failed: ${entry.error || 'unknown error'}`] };
  }
  if (entry.diffRatio === null || typeof entry.diffRatio !== 'number') {
    reasons.push('diffRatio missing');
  } else if (entry.diffRatio > thresholds.maxDiffRatio) {
    reasons.push(`diffRatio ${entry.diffRatio} > ${thresholds.maxDiffRatio}`);
  }
  if (entry.inkLikeDiffRatio !== null && entry.inkLikeDiffRatio > thresholds.maxInkLikeDiffRatio) {
    reasons.push(`inkLikeDiffRatio ${entry.inkLikeDiffRatio} > ${thresholds.maxInkLikeDiffRatio}`);
  }
  if (entry.maxBoxDeltaPx !== null && entry.maxBoxDeltaPx > thresholds.maxBoxDeltaPx) {
    reasons.push(`maxBoxDeltaPx ${entry.maxBoxDeltaPx} > ${thresholds.maxBoxDeltaPx}`);
  }
  if (entry.auditBlankRatio !== null && entry.auditBlankRatio > thresholds.maxBlankRatio) {
    reasons.push(`auditBlankRatio ${entry.auditBlankRatio} > ${thresholds.maxBlankRatio} (blank page suspect)`);
  }
  return { pass: reasons.length === 0, passReasons: reasons };
}

/**
 * Build sweep targets from a `games.json` array or `{ games: [...] }` object.
 * Relative `url` / `auditUrl` resolve against `options.baseUrl` via `new URL`.
 * `options.onlyIds` (optional array) filters by exact game id.
 * `auditUrl` is `null` when absent unless `options.auditBaseUrl` is explicitly
 * passed (explicit CLI override only).
 */
function buildGameTargets(gamesJson, options) {
  const opts = isPlainObject(options) ? options : {};
  const baseUrl = opts.baseUrl ? String(opts.baseUrl) : DEFAULT_BASE_URL;
  const list = Array.isArray(gamesJson)
    ? gamesJson
    : (isPlainObject(gamesJson) && Array.isArray(gamesJson.games) ? gamesJson.games : []);

  if (opts.onlyIds !== undefined && opts.onlyIds !== null && !Array.isArray(opts.onlyIds)) {
    throw new TypeError('options.onlyIds must be an array when provided');
  }
  const onlySet = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds.map((id) => String(id))) : null;

  const targets = [];
  for (const raw of list) {
    if (!isPlainObject(raw) || raw.id === undefined || raw.id === null || String(raw.id) === '') continue;
    const id = String(raw.id);
    if (onlySet && !onlySet.has(id)) continue;
    const title = raw.title !== undefined && raw.title !== null ? String(raw.title) : id;
    const originalUrl = raw.url ? new URL(String(raw.url), baseUrl).href : null;
    let auditUrl = raw.auditUrl ? new URL(String(raw.auditUrl), baseUrl).href : null;
    if (!auditUrl && opts.auditBaseUrl) {
      auditUrl = new URL(`${encodeURIComponent(id)}/index.html`, ensureTrailingSlash(opts.auditBaseUrl)).href;
    }
    targets.push({ id, title, originalUrl, auditUrl });
  }
  return targets;
}

function isBoxVisible(box) {
  if (!box || typeof box !== 'object' || Array.isArray(box)) return false;
  if (box.visible === false || box.hidden === true || box.display === 'none' || box.visibility === 'hidden') {
    return false;
  }
  const w = box.w !== undefined ? box.w : box.width;
  const h = box.h !== undefined ? box.h : box.height;
  if (w !== undefined && Number(w) <= 0) return false;
  if (h !== undefined && Number(h) <= 0) return false;
  return true;
}

function finiteCoord(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Compare visible boxes matched BY INDEX after filtering to visible boxes
 * (drops null/non-objects, `visible:false`, `hidden:true`, `display:'none'`,
 * `visibility:'hidden'`, and zero/negative `w` or `h` when present).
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
  const orig = (Array.isArray(originalBoxes) ? originalBoxes : []).filter(isBoxVisible);
  const audit = (Array.isArray(auditBoxes) ? auditBoxes : []).filter(isBoxVisible);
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
    const ax = a.x !== undefined ? a.x : a.left;
    const ay = a.y !== undefined ? a.y : a.top;
    const bx = b.x !== undefined ? b.x : b.left;
    const by = b.y !== undefined ? b.y : b.top;
    const dx = Math.abs(finiteCoord(bx) - finiteCoord(ax));
    const dy = Math.abs(finiteCoord(by) - finiteCoord(ay));
    const dw = Math.abs(finiteCoord(b.w !== undefined ? b.w : b.width) - finiteCoord(a.w !== undefined ? a.w : a.width));
    const dh = Math.abs(finiteCoord(b.h !== undefined ? b.h : b.height) - finiteCoord(a.h !== undefined ? a.h : a.height));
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
  const entry = {
    ...r,
    id: r.id !== undefined && r.id !== null ? String(r.id) : 'unknown',
    ok: r.ok === true,
    diffRatio: nullableNumber(r.diffRatio),
    inkLikeDiffRatio: nullableNumber(r.inkLikeDiffRatio),
    maxBoxDeltaPx: nullableNumber(r.maxBoxDeltaPx),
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
 * Counts satisfy `comparedCount + failedCount + skippedCount === totalGames`:
 * `comparedCount` = successfully compared non-skipped games; `failedCount` =
 * non-skipped games with `ok !== true`; skipped entries are reported via
 * `games[].skipped` and `pass: null` (never fake-passed).
 */
function summarizeSweepResults(results, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const thresholds = resolveThresholds(opts.thresholds);
  const list = Array.isArray(results) ? results : [];
  const games = list.map((entry) => normalizeResultEntry(entry, thresholds));
  let comparedCount = 0;
  let failedCount = 0;
  let passCount = 0;
  for (const game of games) {
    if (game.skipped) continue;
    if (game.ok === true) {
      comparedCount += 1;
      if (game.pass === true) passCount += 1;
    } else {
      failedCount += 1;
    }
  }
  return {
    windowValid: false,
    evidenceLayer: 'reference-sweep-nonexclusive',
    totalGames: games.length,
    comparedCount,
    failedCount,
    passCount,
    games,
  };
}

function collectPageSnapshot(maxBoxes) {
  var limit = typeof maxBoxes === 'number' && maxBoxes > 0 ? maxBoxes : 200;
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
      var htag = String(hit.tagName || '').toLowerCase();
      var hcs = window.getComputedStyle ? window.getComputedStyle(hit) : null;
      var bg = hcs && hcs.backgroundColor ? String(hcs.backgroundColor) : '';
      var transparentBg = bg === '' || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)';
      if (htag === 'canvas' || htag === 'img' || htag === 'svg' || htag === 'video' || !transparentBg) {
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
    nonWhiteSampleRatio: samples > 0 ? nonWhite / samples : 0,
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

    const notes = [];
    if (boxDelta.countDelta !== 0) notes.push(`visible box count delta=${boxDelta.countDelta}`);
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
  const baseUrl = opts.baseUrl ? String(opts.baseUrl) : DEFAULT_BASE_URL;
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
    gamesJson = JSON.parse(fs.readFileSync(path.resolve(String(opts.gamesJsonPath)), 'utf8'));
  }
  if (gamesJson === null) {
    const gamesUrl = new URL('games.json', ensureTrailingSlash(baseUrl)).href;
    gamesJson = await fetchJson(gamesUrl);
  }

  let targets = buildGameTargets(gamesJson, {
    baseUrl,
    onlyIds: opts.onlyIds,
    auditBaseUrl: opts.auditBaseUrl,
  });
  if (opts.maxGames !== undefined && opts.maxGames !== null) {
    const maxGames = Number(opts.maxGames);
    if (!Number.isInteger(maxGames) || maxGames < 0) {
      throw new RangeError(`maxGames must be a non-negative integer, got ${String(opts.maxGames)}`);
    }
    targets = targets.slice(0, maxGames);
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
  try {
    browser = typeof d.browserFactory === 'function'
      ? await d.browserFactory(launchOptions)
      : await resolveChromium(opts.playwrightFrom).launch(launchOptions);
    if (!browser) throw new Error('browser launch returned no browser instance');
    for (const target of targets) {
      rawResults.push(await runGame(target, browser, settings, thresholds, computeImageDiff, outDir));
    }
  } finally {
    await closeQuietly(browser);
  }

  const summary = summarizeSweepResults(rawResults, { thresholds });
  const report = {
    ...summary,
    skippedCount: summary.games.filter((g) => Boolean(g.skipped)).length,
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
  --fail-on-diff           Exit 1 if failedCount>0 or any game has pass=false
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
    process.stdout.write(`\nSummary: total=${report.totalGames} compared=${report.comparedCount} failed=${report.failedCount} pass=${report.passCount} skipped=${report.skippedCount} windowValid=${report.windowValid}\n`);
    process.stdout.write(`Wrote ${path.join(path.resolve(parsed.options.outDir), 'sweep-report.json')} and TRACKB-SWEEP.md\n`);
    if (parsed.failOnDiff && (report.failedCount > 0 || report.games.some((g) => g.pass === false))) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`[online-sweep] sweep failed: ${String(err && err.stack ? err.stack : err)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  mainCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[online-sweep] fatal: ${String(err && err.message ? err.message : err)}\n`);
    process.exitCode = 1;
  });
}

export { buildGameTargets, compareBoxLists, summarizeSweepResults, runSweep };
