/**
 * Unified parity report for the AIR visual-diff matrix + sample gate (M666).
 *
 * The matrix verdict (`air-visual-diff-matrix/1`) is a pixel verdict only:
 * a cell passes when its compare report passes, which in turn accepts the
 * AIR capture on `ok`/exit-code/`report.pass`/bytes alone
 * (`evaluateAirCapture` in `compare.mjs`). The standalone sample gate
 * (`air-sample-gate/1` in `../air-gate/sample-gate.mjs`) is stricter — it
 * cross-checks the runner report blocks (zero-dom, console, runtime,
 * diagnostics), screenshot digests, and re-derives the visual diff from
 * the supplied bytes. This module joins the two verdicts into one
 * deterministic parity summary:
 *
 *   parity cell pass = visual report pass AND sample-gate pass
 *   parity pass      = every cell passes (AND of cells)
 *
 * Neither upstream verdict is edited or weakened: the sample gate is
 * reused as-is (`evaluateSampleGate`), the matrix summary is rebuilt
 * with `buildMatrixSummary`, and per-cell visual reports are rebuilt
 * with `buildVisualDiffReport` when the caller supplies only evidence.
 *
 * Thresholds: when the caller supplies none, the parity ladder uses the
 * strict-zero sample-gate defaults (`DEFAULT_SAMPLE_GATE_THRESHOLDS`),
 * i.e. pixel-identical screenshots are required — unlike the opt-in
 * visual-diff ladder, which stays `null` (pass unchanged) without
 * caller thresholds. The default literals in the two modules are pinned
 * equal by test. Both legs of a cell share ONE resolved ladder
 * (`resolveSampleGateThresholds` over `pixelThresholds`/`thresholds`/
 * `tolerance`, per-cell winning over run/input `--thresholds` when set):
 * the visual rebuild and `evaluateSampleGate` receive the same resolved
 * thresholds/tileSize/topRegions so tolerance can never diverge between legs.
 * A supplied `visualReport` is trusted only after cross-checking its schema
 * (`air-visual-diff/1`), `ok`/`reasons` consistency, and the parity pixel
 * ladder against the cell's screenshot bytes (or `visualDiff` stats when
 * bytes are absent); it can never turn a failing ladder green. Masks are not
 * supported by the sample gate: supplying non-empty `maskRegions` adds an
 * explicit fail-closed reason instead of letting the two legs diverge silently.
 *
 * Inputs (`evaluateParityCell` / `buildParitySummary` cells):
 * `{ gameId, viewport, sampleReport, sampleExitCode, originalBytes,
 * airBytes, visualReport?, visualDiff?, thresholds?, pixelThresholds?, tolerance? }`
 * where `visualReport` is an `air-visual-diff/1` report. When it is absent,
 * the report is rebuilt from the bytes + visualDiff (a rebuild that
 * cannot run yields `visualPass: false` with a recorded reason).
 * Missing sample evidence fails closed through `evaluateSampleGate`.
 *
 * `runParityReport` returns `{ summary, matrix, markdown, html, exitCode, outPaths }`:
 * `summary` is the unified `air-visual-diff-parity/1` verdict (visual AND
 * sample); `matrix` is the visual-only `air-visual-diff-matrix/1` rebuild
 * from per-cell visual results (sample-only failures appear only in `summary`,
 * matching matrix schema semantics). Each `summary.cells[i]` carries the
 * applied `thresholds`, `visual` ladder stats (`diffPixels`, `diffRatio`,
 * `inkMass`, `maxChannelDiff`, `hotspotTiles`, `tolerance`, `thresholdPass`),
 * and sanitized `sample` check summaries (with `status`), and summaries render
 * the resolved thresholds + hotspot/ratio/tolerance columns in Markdown/HTML.
 *
 * CLI: `node tools/air-visual-diff/parity.mjs --input <json|@file>
 *   [--input-file <file>] [--out-dir <out/...>] [--thresholds <json>]`
 * The input JSON is `{ cells: [...], thresholds?, tolerance? }` with PNG bytes as
 * base64 (`originalBytesB64` / `airBytesB64`). Outputs
 * `parity-report.json` (+ `.md` / `.html`) under the out dir; exits
 * 0 (all pass), 1 (fail-closed, reports still written), 2 (usage:
 * bad flags, malformed JSON including `--thresholds`, unreadable input file,
 * refused/colliding paths or input aliasing — nothing written).
 * No timestamps, no absolute host paths, no randomness: cells are sorted
 * by the matrix rules and keys by `stableStringify`, so identical inputs
 * stringify byte-identically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  resolveSampleGateThresholds,
  SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS,
  DEFAULT_SAMPLE_GATE_TILE_SIZE,
  DEFAULT_SAMPLE_GATE_TOP_REGIONS,
} from '../air-gate/sample-gate.mjs';
import {
  buildVisualDiffReport,
  stableStringify,
  VISUAL_DIFF_SCHEMA,
  evaluateVisualDiffThresholds,
} from './report.mjs';
import { computeVisualDiff, normalizeImageInput } from './diff.mjs';
import {
  buildMatrixSummary,
  sortMatrixCells,
  formatViewportLabel,
  normalizeViewportSpec,
} from './matrix.mjs';
import {
  assertVisualDiffPathAllowed,
  canonicalizePathForGuardNative,
} from './capture.mjs';
import { UsageConfigError } from './compare.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const PARITY_SCHEMA = 'air-visual-diff-parity/1';
export const PARITY_SCHEMA_VERSION = 1;

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function sameExistingFile(a, b) {
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    return sa.isFile() && sb.isFile() && sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function positiveIntOr(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegIntOr(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function errorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeMarkdownCell(text) {
  return String(text).replaceAll('|', '\\|').replaceAll('\n', ' ').replaceAll('\r', ' ');
}

function formatNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a';
}

/**
 * Sanitize one sample-gate report into the parity cell row: checks reduce to
 * `{ pass, reasonCount, status }`, `failedChecks` is derived from check
 * outcomes in canonical `SAMPLE_GATE_CHECK_IDS` order (never trusts a forged
 * upstream list to omit failing checks), and `pass` requires `g.pass`,
 * `g.ok` and `exitCodeForSampleGateReport` to all agree. Malformed/junk gate
 * reports fail closed by construction.
 */
export function summarizeSampleGateReport(gate) {
  const g = isObjectLike(gate) ? gate : null;
  const checks = {};
  const derivedFailed = [];
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    const check = g && isObjectLike(g.checks) ? g.checks[id] : null;
    const checkPass = Boolean(check && check.pass === true
      && Array.isArray(check.reasons) && check.reasons.length === 0);
    checks[id] = {
      pass: checkPass,
      reasonCount: check && Array.isArray(check.reasons) ? check.reasons.length : 0,
      status: check && typeof check.status === 'string' ? check.status : (checkPass ? 'evaluated' : 'missing'),
    };
    if (!checkPass) derivedFailed.push(id);
  }
  const pass = Boolean(g && g.pass === true && g.ok === true
    && derivedFailed.length === 0 && exitCodeForSampleGateReport(g) === 0);
  return {
    schema: g && typeof g.schema === 'string' ? g.schema : null,
    pass,
    failedChecks: pass ? [] : (derivedFailed.length > 0 ? derivedFailed : [...SAMPLE_GATE_CHECK_IDS]),
    checks,
    reasons: g && Array.isArray(g.reasons) ? g.reasons.filter((r) => typeof r === 'string') : [],
  };
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resolveCanonicalLabel(c, normalizedViewport) {
  if (typeof c.label === 'string' && c.label.trim()) return c.label.trim();
  if (normalizedViewport) return formatViewportLabel(normalizedViewport);
  if (isObjectLike(c.viewport)
    && typeof c.viewport.width === 'number' && typeof c.viewport.height === 'number'
    && typeof c.viewport.dpr === 'number') {
    try { return formatViewportLabel(c.viewport); } catch { return null; }
  }
  return null;
}

/**
 * Cross-check a caller-supplied `air-visual-diff/1` visual report against the
 * resolved parity ladder. Returns `{ pass, problems, ladderVerdict }`.
 * Never invents stats: ladder evaluation uses the byte-derived diff when both
 * PNGs are present, else `c.visualDiff` or a complete `visualReport.summary`.
 */
function crossCheckSuppliedVisualReport(visualReport, c, resolved, computedDiff) {
  const problems = [];
  if (visualReport.schema !== VISUAL_DIFF_SCHEMA) {
    problems.push(`visual: report schema must be ${VISUAL_DIFF_SCHEMA}, got ${String(visualReport.schema)} (fail-closed)`);
  }
  if (visualReport.ok === false) {
    problems.push('visual: report ok === false (fail-closed)');
  }
  const reportReasons = Array.isArray(visualReport.reasons) ? visualReport.reasons : null;
  if (visualReport.pass === true && reportReasons && reportReasons.length > 0) {
    problems.push('visual: report pass === true with non-empty reasons (fail-closed)');
  }
  let source = computedDiff;
  if (!source && isObjectLike(c.visualDiff)) source = c.visualDiff;
  if (!source && isObjectLike(visualReport.summary)) {
    const s = visualReport.summary;
    const stats = {
      width: s.width, height: s.height, totalPixels: s.totalPixels,
      countedPixels: s.countedPixels, diffPixels: s.diffPixels,
      diffRatio: s.diffRatio, maxChannelDiff: s.maxChannelDiff,
      inkMass: s.inkMass, meanAbsDiff: s.meanAbsDiff,
      tolerance: s.tolerance,
      tiles: Array.isArray(visualReport.tiles) ? visualReport.tiles : undefined,
    };
    if (typeof s.countedPixels === 'number' && typeof s.diffPixels === 'number'
      && typeof s.diffRatio === 'number' && typeof s.maxChannelDiff === 'number'
      && typeof s.inkMass === 'number' && typeof s.meanAbsDiff === 'number') {
      source = stats;
    }
  }
  let ladderVerdict = null;
  if (source && typeof source.diffPixels === 'number' && typeof source.countedPixels === 'number'
    && typeof source.diffRatio === 'number' && typeof source.maxChannelDiff === 'number'
    && typeof source.inkMass === 'number' && typeof source.meanAbsDiff === 'number') {
    ladderVerdict = evaluateVisualDiffThresholds(source, resolved.thresholds);
    if (ladderVerdict && !ladderVerdict.pass) {
      for (const r of ladderVerdict.reasons) problems.push(`visual ladder: ${r}`);
    }
  } else {
    problems.push('visual: insufficient diff stats to verify parity threshold ladder (fail-closed)');
  }
  return { pass: problems.length === 0, problems, ladderVerdict };
}

/**
 * Evaluate one parity cell. Never throws: any unexpected error is folded into
 * a fail-closed row. Both legs share one resolved sample-gate ladder; `pass` is
 * visualPass AND samplePass, and neither leg can be lifted by the other.
 */
export function evaluateParityCell(cell = {}) {
  try {
    return evaluateParityCellInner(cell);
  } catch (err) {
    return {
      gameId: isObjectLike(cell) && typeof cell.gameId === 'string' ? cell.gameId : null,
      label: isObjectLike(cell) && typeof cell.label === 'string' ? cell.label : null,
      viewport: isObjectLike(cell) ? cell.viewport ?? null : null,
      pass: false,
      ok: false,
      visualPass: false,
      visualRebuilt: false,
      samplePass: false,
      sample: summarizeSampleGateReport(null),
      visual: { schema: null, identical: null, diffPixels: null, diffRatio: null, inkMass: null, maxChannelDiff: null, hotspotTiles: null, tolerance: null, thresholdPass: null },
      thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
      reasons: [`parity cell evaluation failed closed: ${errorMessage(err)}`],
    };
  }
}

function evaluateParityCellInner(cell) {
  const c = isObjectLike(cell) ? cell : {};
  let viewport = c.viewport ?? null;
  if (typeof viewport === 'string' || Array.isArray(viewport)) {
    try { viewport = normalizeViewportSpec(viewport); } catch { viewport = c.viewport; }
  }
  const label = resolveCanonicalLabel({ ...c, viewport }, isObjectLike(viewport) ? viewport : null);
  const reasons = [];
  const pushReason = (text) => { if (!reasons.includes(text)) reasons.push(text); };

  const { thresholds: resolvedThresholds, problems: thresholdProblems } = resolveSampleGateThresholds(
    { thresholds: c.thresholds, pixelThresholds: c.pixelThresholds, tolerance: c.tolerance },
  );
  const effectiveThresholds = { ...(resolvedThresholds || DEFAULT_SAMPLE_GATE_THRESHOLDS) };
  const tileSize = positiveIntOr(c.tileSize, DEFAULT_SAMPLE_GATE_TILE_SIZE);
  const topRegions = nonNegIntOr(c.topRegions, DEFAULT_SAMPLE_GATE_TOP_REGIONS);
  const legConfigReasons = [];
  for (const p of thresholdProblems) {
    const text = `threshold config: ${p}`;
    pushReason(text);
    legConfigReasons.push(text);
  }
  if (c.tileSize !== undefined && !(Number.isInteger(c.tileSize) && c.tileSize > 0)) {
    const text = `tileSize must be a positive integer, got ${String(c.tileSize)}`;
    pushReason(text);
    legConfigReasons.push(text);
  }
  if (c.topRegions !== undefined && !(Number.isInteger(c.topRegions) && c.topRegions >= 0)) {
    const text = `topRegions must be a non-negative integer, got ${String(c.topRegions)}`;
    pushReason(text);
    legConfigReasons.push(text);
  }
  const effectiveTileSize = Number.isInteger(c.tileSize) && c.tileSize > 0 ? tileSize : undefined;
  const effectiveTopRegions = Number.isInteger(c.topRegions) && c.topRegions >= 0 ? topRegions : undefined;

  let maskReasonAdded = false;
  if (Array.isArray(c.maskRegions) && c.maskRegions.length > 0) {
    pushReason('maskRegions not supported by parity: sample gate evaluates unmasked pixels (fail-closed)');
    maskReasonAdded = true;
  }

  const origBytes = toByteArray(c.originalBytes);
  const airBytesArr = toByteArray(c.airBytes);
  const hasBytes = Boolean(origBytes && origBytes.byteLength > 0 && airBytesArr && airBytesArr.byteLength > 0);
  let computedDiff = null;
  if (hasBytes && resolvedThresholds) {
    try {
      computedDiff = computeVisualDiff(
        normalizeImageInput(origBytes, 'original'),
        normalizeImageInput(airBytesArr, 'air'),
        { tolerance: effectiveThresholds.tolerance, tileSize, topRegions },
      );
    } catch (err) {
      pushReason(`visual diff computation failed: ${errorMessage(err)}`);
    }
  }

  let visualReport = isObjectLike(c.visualReport) ? c.visualReport : null;
  let suppliedCheckPass = true;
  let visualRebuilt = false;
  let thresholdPass = null;
  if (!visualReport) {
    try {
      if (computedDiff && hasBytes) {
        visualReport = buildVisualDiffReport({
          originalBytes: origBytes,
          airBytes: airBytesArr,
          diff: computedDiff,
          thresholds: effectiveThresholds,
          meta: { gameId: c.gameId ?? null, label, viewport: viewport ?? null },
        });
      } else {
        const diff = computedDiff || (isObjectLike(c.visualDiff) ? c.visualDiff : null);
        if (diff) {
          const verdict = evaluateVisualDiffThresholds(diff, effectiveThresholds);
          const verdictReasons = [...(verdict ? verdict.reasons : ['visualDiff ladder unavailable'])];
          visualReport = {
            schema: VISUAL_DIFF_SCHEMA,
            ok: verdictReasons.length === 0,
            pass: verdictReasons.length === 0,
            reasons: verdictReasons,
            summary: {
              identical: diff.diffPixels === 0 && (diff.maskedDiffPixels ?? 0) === 0,
              diffPixels: numOrNull(diff.diffPixels),
              diffRatio: numOrNull(diff.diffRatio),
              inkMass: numOrNull(diff.inkMass),
              maxChannelDiff: numOrNull(diff.maxChannelDiff),
              tolerance: numOrNull(diff.tolerance),
            },
            tiles: Array.isArray(diff.tiles) ? diff.tiles : [],
            thresholdVerdict: verdict,
          };
        }
      }
      visualRebuilt = visualReport !== null;
      if (visualReport && visualReport.thresholdVerdict && typeof visualReport.thresholdVerdict.pass === 'boolean') {
        thresholdPass = visualReport.thresholdVerdict.pass;
      } else if (computedDiff) {
        const v = evaluateVisualDiffThresholds(computedDiff, effectiveThresholds);
        thresholdPass = v ? v.pass : null;
      }
    } catch (err) {
      visualReport = null;
      pushReason(`visual report rebuild failed: ${errorMessage(err)}`);
    }
  } else {
    const check = crossCheckSuppliedVisualReport(visualReport, c, { thresholds: effectiveThresholds }, computedDiff);
    suppliedCheckPass = check.pass;
    for (const p of check.problems) {
      pushReason(p);
      legConfigReasons.push(p);
    }
    if (check.ladderVerdict) thresholdPass = check.ladderVerdict.pass;
  }

  if (visualReport && visualReport.pass !== true) {
    let added = 0;
    for (const r of Array.isArray(visualReport.reasons) ? visualReport.reasons : []) {
      if (typeof r === 'string' && r.length > 0) { pushReason(`visual: ${r}`); added += 1; }
    }
    if (added === 0 && visualReport.pass !== true) pushReason('visual: report pass !== true (fail-closed)');
  }
  if (!visualReport) {
    pushReason('visual: report missing (fail-closed)');
  }

  let gate = null;
  try {
    gate = evaluateSampleGate(
      {
        gameId: c.gameId ?? undefined,
        sampleReport: c.sampleReport ?? null,
        sampleExitCode: c.sampleExitCode,
        originalBytes: c.originalBytes,
        airBytes: c.airBytes,
        visualDiff: c.visualDiff,
        thresholds: effectiveThresholds,
        requireVisual: true,
        extraReasons: legConfigReasons.length > 0 ? legConfigReasons : undefined,
      },
      {
        thresholds: effectiveThresholds,
        ...(effectiveTileSize !== undefined ? { tileSize: effectiveTileSize } : {}),
        ...(effectiveTopRegions !== undefined ? { topRegions: effectiveTopRegions } : {}),
        requestedViewport: isObjectLike(viewport) ? viewport : undefined,
        requireVisual: true,
      },
    );
  } catch (err) {
    pushReason(`sample gate evaluation failed: ${errorMessage(err)}`);
  }
  const sample = summarizeSampleGateReport(gate);
  for (const id of sample.failedChecks) {
    const check = gate && isObjectLike(gate.checks) ? gate.checks[id] : null;
    const list = check && Array.isArray(check.reasons) ? check.reasons : [];
    let count = 0;
    for (const r of list) {
      if (typeof r === 'string' && r.length > 0) { pushReason(`sample:${id}: ${r}`); count += 1; }
    }
    if (count === 0) pushReason(`sample:${id}: check failed (fail-closed)`);
  }
  const samplePass = sample.pass;
  const visualPass = Boolean(
    visualReport
    && suppliedCheckPass
    && visualReport.pass === true
    && visualReport.ok !== false
    && !(Array.isArray(visualReport.reasons) && visualReport.reasons.length > 0)
    && thresholdPass !== false
    && legConfigReasons.length === 0
    && !maskReasonAdded,
  );
  const vSummary = visualReport && isObjectLike(visualReport.summary) ? visualReport.summary : {};
  const hotspotTiles = numOrNull(vSummary.hotspotTiles)
    ?? (computedDiff ? numOrNull(computedDiff.hotspotTiles) ?? countHotspotTilesSafe(computedDiff) : null);

  return {
    gameId: typeof c.gameId === 'string' && c.gameId ? c.gameId : null,
    label,
    viewport: viewport ?? null,
    pass: visualPass && samplePass,
    ok: visualPass && samplePass,
    visualPass,
    visualRebuilt,
    samplePass,
    sample,
    visual: {
      schema: visualReport && typeof visualReport.schema === 'string' ? visualReport.schema : null,
      identical: vSummary.identical === true ? true : (vSummary.identical === false ? false : null),
      diffPixels: numOrNull(vSummary.diffPixels) ?? (computedDiff ? numOrNull(computedDiff.diffPixels) : null),
      diffRatio: numOrNull(vSummary.diffRatio) ?? (computedDiff ? numOrNull(computedDiff.diffRatio) : null),
      inkMass: numOrNull(vSummary.inkMass) ?? (computedDiff ? numOrNull(computedDiff.inkMass) : null),
      maxChannelDiff: numOrNull(vSummary.maxChannelDiff) ?? (computedDiff ? numOrNull(computedDiff.maxChannelDiff) : null),
      hotspotTiles,
      tolerance: numOrNull(vSummary.tolerance) ?? (computedDiff ? numOrNull(computedDiff.tolerance) : effectiveThresholds.tolerance),
      thresholdPass: typeof thresholdPass === 'boolean' ? thresholdPass : null,
    },
    thresholds: gate && isObjectLike(gate.thresholds) ? { ...gate.thresholds } : { ...effectiveThresholds },
    reasons,
  };
}

function countHotspotTilesSafe(diff) {
  if (!diff || !Array.isArray(diff.tiles)) return null;
  let n = 0;
  for (const t of diff.tiles) if (isObjectLike(t) && typeof t.diffPixels === 'number' && t.diffPixels > 0) n += 1;
  return n;
}

function normalizePreEvaluatedRow(raw) {
  const sample = isObjectLike(raw.sample) ? raw.sample : {};
  const sampleChecks = isObjectLike(sample.checks) ? sample.checks : {};
  const reportedFailed = Array.isArray(sample.failedChecks) ? sample.failedChecks : null;
  const sampleFailed = SAMPLE_GATE_CHECK_IDS.filter((id) => {
    if (reportedFailed && reportedFailed.includes(id)) return true;
    const chk = isObjectLike(sampleChecks[id]) ? sampleChecks[id] : null;
    if (!chk || chk.pass !== true) return true;
    if (Array.isArray(chk.reasons) && chk.reasons.length > 0) return true;
    return false;
  });
  const samplePass = raw.samplePass === true && sample.pass !== false
    && (!reportedFailed || reportedFailed.length === 0) && sampleFailed.length === 0;
  const visualPass = raw.visualPass === true;
  const pass = raw.pass === true && visualPass && samplePass;
  const rowReasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];
  if (pass && rowReasons.length === 0) {
    // consistent green row
  } else if (rowReasons.length === 0) {
    rowReasons.push('parity row failed or internally inconsistent (fail-closed)');
  }
  return {
    ...raw,
    pass,
    ok: pass && raw.ok !== false,
    visualPass,
    samplePass,
    sample: {
      ...sample,
      pass: samplePass,
      failedChecks: samplePass ? [] : sampleFailed,
    },
    visual: isObjectLike(raw.visual) ? raw.visual : { diffPixels: null },
    thresholds: (() => {
      const resolved = resolveSampleGateThresholds(
        isObjectLike(raw.thresholds) ? { thresholds: raw.thresholds } : {},
      ).thresholds;
      return resolved ? { ...resolved } : { ...DEFAULT_SAMPLE_GATE_THRESHOLDS };
    })(),
    reasons: rowReasons,
  };
}

function formatThresholdsInline(thresholds) {
  if (!isObjectLike(thresholds)) return 'n/a';
  return ['maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass', 'maxHotspotTiles', 'tolerance']
    .map((k) => `${k}=${formatNum(thresholds[k])}`).join(', ');
}

/**
 * Fold parity cells into the deterministic parity summary (O(n log n) for
 * sorting + O(n) aggregation/dedup). Accepts evidence inputs, pre-evaluated
 * rows (cross-checked so `pass` can never exceed `visualPass && samplePass`),
 * or matrix cell objects carrying `.parity`. `thresholds` in the result is the
 * resolved ladder when uniform across cells (or the `options.thresholds` /
 * default resolved ladder for an empty fold); `thresholdsUniform` flags when
 * cells applied different ladders (see per-cell `row.thresholds`).
 */
export function buildParitySummary(cells = [], options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const list = Array.isArray(cells) ? cells : [];
  const rows = list.map((cell) => {
    const candidate = isObjectLike(cell) && isObjectLike(cell.parity) && typeof cell.parity.pass === 'boolean'
      ? cell.parity
      : cell;
    const preEvaluated = isObjectLike(candidate) && typeof candidate.pass === 'boolean'
      && typeof candidate.visualPass === 'boolean' && isObjectLike(candidate.sample);
    return normalizePreEvaluatedRow(preEvaluated ? candidate : evaluateParityCell(candidate));
  });
  const sorted = sortMatrixCells(rows);
  const passed = sorted.filter((r) => r.pass).length;
  const allPass = sorted.length > 0 && passed === sorted.length;
  const reasons = allPass
    ? []
    : [`parity failed: ${sorted.length - passed} of ${sorted.length} cell(s) failed`];
  const seenReasons = new Set(reasons);
  for (const row of sorted) {
    if (!row.pass) {
      for (const r of row.reasons) {
        if (!seenReasons.has(r)) { seenReasons.add(r); reasons.push(r); }
      }
    }
  }
  const firstThresholds = sorted.length > 0 && isObjectLike(sorted[0].thresholds)
    ? sorted[0].thresholds
    : resolveSampleGateThresholds(opts.thresholds !== undefined ? { thresholds: opts.thresholds } : {}).thresholds
      || { ...DEFAULT_SAMPLE_GATE_THRESHOLDS };
  const firstKey = stableStringify(firstThresholds);
  let uniform = true;
  for (const r of sorted) {
    if (stableStringify(r.thresholds) !== firstKey) { uniform = false; break; }
  }
  const thresholds = { ...firstThresholds };
  return {
    schema: PARITY_SCHEMA,
    schemaVersion: PARITY_SCHEMA_VERSION,
    pass: allPass,
    ok: allPass,
    windowValid: false,
    perfClaim: false,
    thresholds,
    thresholdsUniform: uniform,
    cellCount: sorted.length,
    passedCells: passed,
    failedCells: sorted.length - passed,
    failedChecks: [...new Set(sorted.flatMap((r) => (r.sample && Array.isArray(r.sample.failedChecks) ? r.sample.failedChecks : [])))].sort(),
    worstCell: (() => {
      if (sorted.length === 0) return null;
      const ranked = [...sorted].sort((a, b) => {
        const passDelta = (a.pass ? 1 : 0) - (b.pass ? 1 : 0);
        if (passDelta !== 0) return passDelta;
        const diffA = a.visual && typeof a.visual.diffPixels === 'number' ? a.visual.diffPixels : -1;
        const diffB = b.visual && typeof b.visual.diffPixels === 'number' ? b.visual.diffPixels : -1;
        if (diffB !== diffA) return diffB - diffA;
        const ka = `${a.gameId}|${a.label}`;
        const kb = `${b.gameId}|${b.label}`;
        if (ka !== kb) return ka < kb ? -1 : 1;
        const sa = stableStringify(a);
        const sb = stableStringify(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      });
      return `${ranked[0].gameId}|${ranked[0].label}`;
    })(),
    cells: sorted,
    reasons,
  };
}

/** Deterministic Markdown summary for a parity summary object. */
export function buildParityMarkdownReport(summary) {
  const s = isObjectLike(summary) ? summary : buildParitySummary([]);
  const cells = sortMatrixCells(Array.isArray(s.cells) ? s.cells : []);
  const lines = [];
  lines.push('# AIR parity report');
  lines.push('');
  lines.push(`- schema: ${s.schema || PARITY_SCHEMA}`);
  lines.push(`- pass: ${s.pass === true} · windowValid=false · perfClaim=false`);
  lines.push(`- cells: ${formatNum(s.cellCount)} (${formatNum(s.passedCells)} passed, ${formatNum(s.failedCells)} failed) · worstCell ${escapeMarkdownCell(s.worstCell || 'n/a')}`);
  lines.push(`- thresholds (resolved ladder): ${escapeMarkdownCell(formatThresholdsInline(s.thresholds))}${s.thresholdsUniform === false ? ' (per-cell ladders differ; see cells)' : ''}`);
  if (Array.isArray(s.failedChecks) && s.failedChecks.length > 0) {
    lines.push(`- failed sample checks: ${s.failedChecks.map(escapeMarkdownCell).join(', ')}`);
  }
  lines.push('');
  lines.push('| game | viewport | pass | visual | sample | failed checks | diffPixels | diffRatio | inkMass | maxChannelDiff | hotspotTiles | tolerance | ladder |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  if (cells.length === 0) lines.push('| no cells | | | | | | | | | | | | |');
  for (const c of cells) {
    const failed = c.sample && Array.isArray(c.sample.failedChecks) && c.sample.failedChecks.length > 0
      ? c.sample.failedChecks.join(',')
      : '';
    const v = isObjectLike(c.visual) ? c.visual : {};
    lines.push(`| ${escapeMarkdownCell(c.gameId ?? 'n/a')} | ${escapeMarkdownCell(c.label ?? 'n/a')} | ${c.pass ? 'yes' : 'no'} | ${c.visualPass ? 'yes' : 'no'} | ${c.samplePass ? 'yes' : 'no'} | ${escapeMarkdownCell(failed)} | ${formatNum(v.diffPixels)} | ${formatNum(v.diffRatio)} | ${formatNum(v.inkMass)} | ${formatNum(v.maxChannelDiff)} | ${formatNum(v.hotspotTiles)} | ${formatNum(v.tolerance)} | ${v.thresholdPass === null || v.thresholdPass === undefined ? 'n/a' : (v.thresholdPass ? 'pass' : 'fail')} |`);
  }
  const reasons = Array.isArray(s.reasons) ? s.reasons : [];
  if (reasons.length > 0) {
    lines.push('');
    lines.push('## Reasons');
    lines.push('');
    for (const r of reasons) lines.push(`- ${escapeMarkdownCell(r)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Deterministic self-contained HTML summary for a parity summary object. */
export function buildParityHtmlReport(summary) {
  const s = isObjectLike(summary) ? summary : buildParitySummary([]);
  const sortedCells = sortMatrixCells(Array.isArray(s.cells) ? s.cells : []);
  const rows = sortedCells.map((c) => {
    const v = isObjectLike(c.visual) ? c.visual : {};
    return [
      c.gameId ?? 'n/a',
      c.label ?? 'n/a',
      c.pass ? 'yes' : 'no',
      c.visualPass ? 'yes' : 'no',
      c.samplePass ? 'yes' : 'no',
      c.sample && Array.isArray(c.sample.failedChecks) ? c.sample.failedChecks.join(',') : '',
      formatNum(v.diffPixels),
      formatNum(v.diffRatio),
      formatNum(v.inkMass),
      formatNum(v.maxChannelDiff),
      formatNum(v.hotspotTiles),
      formatNum(v.tolerance),
      v.thresholdPass === null || v.thresholdPass === undefined ? 'n/a' : (v.thresholdPass ? 'pass' : 'fail'),
    ];
  });
  const bodyRows = rows.length > 0
    ? rows.map((r) => `<tr>${r.map((v) => `<td>${escapeHtml(v)}</td>`).join('')}</tr>`).join('')
    : '<tr><td colspan="13">no cells</td></tr>';
  const reasons = (Array.isArray(s.reasons) ? s.reasons : []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
  const thresholdsLine = `${formatThresholdsInline(s.thresholds)}${s.thresholdsUniform === false ? ' (per-cell ladders differ; see cells)' : ''}`;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>AIR parity report</title>',
    '<style>',
    'body{font-family:system-ui,sans-serif;background:#0f141a;color:#e6edf3;margin:24px}',
    'table{border-collapse:collapse;font-size:13px} th,td{border:1px solid #33404f;padding:4px 8px;text-align:left}',
    '</style>',
    '</head>',
    '<body>',
    '<h1>AIR parity report</h1>',
    `<p>schema ${escapeHtml(s.schema)} · pass ${escapeHtml(String(s.pass))} · cells ${escapeHtml(formatNum(s.cellCount))} (${escapeHtml(formatNum(s.passedCells))} passed, ${escapeHtml(formatNum(s.failedCells))} failed) · worstCell ${escapeHtml(s.worstCell || 'n/a')} · windowValid=false · perfClaim=false</p>`,
    `<p>thresholds (resolved ladder): ${escapeHtml(thresholdsLine)}</p>`,
    `<table><tr><th>game</th><th>viewport</th><th>pass</th><th>visual</th><th>sample</th><th>failed checks</th><th>diffPixels</th><th>diffRatio</th><th>inkMass</th><th>maxChannelDiff</th><th>hotspotTiles</th><th>tolerance</th><th>ladder</th></tr>${bodyRows}</table>`,
    reasons ? `<h2>Reasons</h2><ul>${reasons}</ul>` : '',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Exit code for a parity summary: 0 only when the summary cross-checks green
 * (schema, pass/ok, non-empty cells, exact counts, array failedChecks,
 * resolved thresholds object present with a uniform ladder, empty
 * summary/cell reasons, and every cell internally consistent across
 * pass/visualPass/samplePass/sample checks and the visual ladder verdict).
 */
export function exitCodeForParityReport(summary) {
  if (!isObjectLike(summary)) return 1;
  if (summary.schema !== PARITY_SCHEMA) return 1;
  if (summary.pass !== true || summary.ok !== true) return 1;
  if (summary.windowValid !== false || summary.perfClaim !== false) return 1;
  if (!Array.isArray(summary.cells) || summary.cells.length === 0) return 1;
  if (summary.cellCount !== summary.cells.length || summary.passedCells !== summary.cells.length || summary.failedCells !== 0) return 1;
  if (!Array.isArray(summary.failedChecks) || summary.failedChecks.length > 0) return 1;
  if (Array.isArray(summary.thresholds) || !isObjectLike(summary.thresholds)) return 1;
  if (summary.schemaVersion !== PARITY_SCHEMA_VERSION) return 1;
  if (summary.thresholdsUniform !== true) return 1;
  for (const key of ['maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass', 'maxHotspotTiles', 'tolerance']) {
    const value = summary.thresholds[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 1;
  }
  if (summary.thresholds.tolerance > 255) return 1;
  if (!Number.isInteger(summary.thresholds.maxHotspotTiles)) return 1;
  if (!Array.isArray(summary.reasons) || summary.reasons.length > 0) return 1;
  for (const cell of summary.cells) {
    if (!isObjectLike(cell) || cell.pass !== true || cell.ok !== true || cell.visualPass !== true || cell.samplePass !== true) return 1;
    if (!isObjectLike(cell.sample) || cell.sample.pass !== true) return 1;
    if (!Array.isArray(cell.sample.failedChecks) || cell.sample.failedChecks.length > 0) return 1;
    if (!Array.isArray(cell.reasons) || cell.reasons.length > 0) return 1;
    if (!isObjectLike(cell.visual)) return 1;
    if (isObjectLike(cell.sample.checks)) {
      for (const chk of Object.values(cell.sample.checks)) {
        if (!isObjectLike(chk) || chk.pass !== true) return 1;
        if (typeof chk.reasonCount === 'number' && chk.reasonCount > 0) return 1;
        if (Array.isArray(chk.reasons) && chk.reasons.length > 0) return 1;
      }
    }
    if (cell.visual.thresholdPass === false) return 1;
  }
  return 0;
}

function decodeBase64Field(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UsageConfigError(`${label} must be a non-empty base64 string when present`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.byteLength === 0 || bytes.toString('base64') !== value.replace(/\s+/g, '')) {
    throw new UsageConfigError(`${label} is not valid base64 PNG data (fail-closed)`);
  }
  return new Uint8Array(bytes);
}

function decodeByteOrBase64(value, label) {
  if (value === undefined || value === null) return null;
  if (value instanceof Uint8Array) return value.byteLength > 0 ? value : null;
  return decodeBase64Field(value, label);
}

/**
 * Normalize one CLI/input cell: base64 PNG fields decode to bytes, viewport
 * normalizes via `normalizeViewportSpec` and canonical `label` defaults to
 * `WxH@dpr` when a viewport is given, and `gameId` passes `validateGameId`.
 * Throws `UsageConfigError` on malformed evidence (exit-2 class).
 */
export function normalizeParityCellInput(raw, index = 0) {
  const c = isObjectLike(raw) ? raw : {};
  if (typeof c.gameId !== 'string' || !c.gameId.trim()) {
    throw new UsageConfigError(`parity cell ${index}: gameId is required`);
  }
  let gameId;
  try { gameId = validateGameId(c.gameId.trim()); } catch (err) {
    throw new UsageConfigError(`parity cell ${index}: ${errorMessage(err)}`);
  }
  let viewport = null;
  if (c.viewport !== undefined && c.viewport !== null) {
    try {
      viewport = normalizeViewportSpec(c.viewport, `parity cell ${index} viewport`);
    } catch (err) {
      throw err instanceof UsageConfigError ? err : new UsageConfigError(errorMessage(err));
    }
  }
  const label = typeof c.label === 'string' && c.label.trim()
    ? c.label.trim()
    : (viewport ? formatViewportLabel(viewport) : null);
  return {
    gameId,
    label,
    viewport,
    sampleReport: c.sampleReport ?? null,
    sampleExitCode: c.sampleExitCode,
    originalBytes: decodeByteOrBase64(c.originalBytesB64 !== undefined ? c.originalBytesB64 : c.originalBytes, `parity cell ${index} originalBytesB64`),
    airBytes: decodeByteOrBase64(c.airBytesB64 !== undefined ? c.airBytesB64 : c.airBytes, `parity cell ${index} airBytesB64`),
    visualReport: isObjectLike(c.visualReport) ? c.visualReport : undefined,
    visualDiff: isObjectLike(c.visualDiff) ? c.visualDiff : undefined,
    thresholds: c.thresholds,
    pixelThresholds: c.pixelThresholds,
    requireVisual: c.requireVisual,
    tolerance: c.tolerance,
    tileSize: c.tileSize,
    topRegions: c.topRegions,
    maskRegions: c.maskRegions,
  };
}

export function parseParityInput(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch (err) {
      throw new UsageConfigError(`parity input JSON parse failed: ${errorMessage(err)}`);
    }
  }
  if (!isObjectLike(parsed) || Array.isArray(parsed)) {
    throw new UsageConfigError('parity input must be a JSON object with a "cells" array');
  }
  if (!Array.isArray(parsed.cells) || parsed.cells.length === 0) {
    throw new UsageConfigError('parity input "cells" must be a non-empty array');
  }
  const cells = parsed.cells.map((cell, i) => normalizeParityCellInput(cell, i));
  const seen = new Set();
  for (const cell of cells) {
    const key = `${cell.gameId}|${cell.label || ''}`;
    if (seen.has(key)) throw new UsageConfigError(`duplicate parity cell: ${key}`);
    seen.add(key);
  }
  return {
    cells,
    thresholds: parsed.thresholds,
    pixelThresholds: parsed.pixelThresholds,
    tolerance: parsed.tolerance,
    tileSize: parsed.tileSize,
    topRegions: parsed.topRegions,
  };
}

/**
 * Full parity run over evidence cells. Returns
 * `{ summary, matrix, markdown, html, exitCode, outPaths }`:
 * - `summary` is the unified `air-visual-diff-parity/1` verdict (visual AND sample);
 * - `matrix` is the visual-only `air-visual-diff-matrix/1` rebuild from the
 *   per-cell visual results (a sample-only failure fails `summary` and appears
 *   in `summary.cells`, while `matrix` stays the visual leg's summary).
 * When `options.outDir`/`options.reportPath` (or markdown/html path) are given,
 * reports are written under the shared visual-diff path guard; usage refusals
 * (guard, collisions, hardlinks, input overwrite, malformed input, duplicates)
 * throw `UsageConfigError` before anything is written. Pass
 * `options.inputFilePath` when input came from a file so outputs are also
 * checked for overwriting/aliasing that file.
 */
export function runParityReport(input = {}, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  let parsed;
  try {
    parsed = parseParityInput(input);
    for (const candidate of [opts.thresholds, parsed.thresholds, parsed.pixelThresholds]) {
      if (candidate !== undefined && candidate !== null
        && (typeof candidate !== 'object' || Array.isArray(candidate))) {
        throw new UsageConfigError('thresholds must be a plain object');
      }
    }
  } catch (err) {
    if (err instanceof UsageConfigError) throw err;
    throw new UsageConfigError(errorMessage(err));
  }
  const inputThresholds = opts.thresholds !== undefined
    ? opts.thresholds
    : (parsed.thresholds !== undefined ? parsed.thresholds : parsed.pixelThresholds);
  const cells = parsed.cells.map((cell) => {
    const hasCellLadder = cell.thresholds !== undefined || cell.pixelThresholds !== undefined;
    return {
      ...cell,
      thresholds: hasCellLadder ? cell.thresholds : inputThresholds,
      pixelThresholds: hasCellLadder ? cell.pixelThresholds : undefined,
      tolerance: cell.tolerance !== undefined
        ? cell.tolerance
        : (!hasCellLadder && opts.tolerance !== undefined ? opts.tolerance : (cell.tolerance ?? (!hasCellLadder ? parsed.tolerance : undefined))),
      tileSize: cell.tileSize !== undefined ? cell.tileSize : parsed.tileSize,
      topRegions: cell.topRegions !== undefined ? cell.topRegions : parsed.topRegions,
    };
  });
  const summary = buildParitySummary(cells, { thresholds: inputThresholds });
  const rowByCanonical = new Map(summary.cells.map((r) => [`${r.gameId}|${r.label || ''}`, r]));
  const matrix = buildMatrixSummary(parsed.cells.map((cell) => {
    const label = cell.label || (cell.viewport ? formatViewportLabel(cell.viewport) : null);
    const row = rowByCanonical.get(`${cell.gameId}|${label || ''}`);
    const baseReport = cell.visualReport && isObjectLike(cell.visualReport) ? cell.visualReport : null;
    const v = row && isObjectLike(row.visual) ? row.visual : {};
    const visualOk = Boolean(row && row.visualPass === true);
    const report = baseReport
      ? {
        ...baseReport,
        pass: visualOk,
        ok: visualOk,
        summary: baseReport.summary || { identical: v.identical ?? null, diffPixels: v.diffPixels ?? null },
        reasons: visualOk
          ? []
          : [...(Array.isArray(baseReport.reasons) ? baseReport.reasons : []), ...(row ? row.reasons.filter((r) => r.startsWith('visual')) : [])],
      }
      : (row ? {
        pass: visualOk,
        ok: visualOk,
        summary: {
          identical: v.identical ?? null,
          diffPixels: v.diffPixels ?? null,
          diffRatio: v.diffRatio ?? null,
          inkMass: v.inkMass ?? null,
          maxChannelDiff: v.maxChannelDiff ?? null,
          hotspotTiles: v.hotspotTiles ?? null,
        },
        reasons: row.reasons.filter((r) => r.startsWith('visual')),
        tiles: [], topRegions: [],
      } : null);
    return {
      gameId: cell.gameId,
      label,
      viewport: cell.viewport,
      status: visualOk ? 'pass' : 'fail',
      report,
    };
  }));
  const markdown = buildParityMarkdownReport(summary);
  const html = buildParityHtmlReport(summary);
  const exitCode = summary.pass ? exitCodeForParityReport(summary) : 1;

  let outPaths = null;
  if (opts.outDir !== undefined || opts.reportPath !== undefined || opts.markdownPath !== undefined || opts.htmlPath !== undefined) {
    const outDir = path.resolve(
      opts.outDir || (opts.reportPath ? path.dirname(path.resolve(opts.reportPath)) : path.join(AUDIT_ROOT, 'out', 'air-parity')),
    );
    outPaths = {
      outDir,
      reportPath: path.resolve(opts.reportPath || path.join(outDir, 'parity-report.json')),
      markdownPath: path.resolve(opts.markdownPath || path.join(outDir, 'parity-report.md')),
      htmlPath: path.resolve(opts.htmlPath || path.join(outDir, 'parity-report.html')),
    };
    const guardOpts = { gameId: opts.gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
    assertVisualDiffPathAllowed(outPaths.reportPath, guardOpts);
    assertVisualDiffPathAllowed(outPaths.markdownPath, guardOpts);
    assertVisualDiffPathAllowed(outPaths.htmlPath, guardOpts);
    const seen = new Map();
    const targets = [
      ['parity-report', outPaths.reportPath],
      ['parity-markdown', outPaths.markdownPath],
      ['parity-html', outPaths.htmlPath],
    ];
    for (const [name, target] of targets) {
      const key = canonicalizePathForGuardNative(target).toLowerCase();
      if (seen.has(key)) {
        throw new UsageConfigError(`refusing to write colliding parity output paths: ${name} (${target}) collides with ${seen.get(key).name} (${seen.get(key).target})`);
      }
      for (const prior of seen.values()) {
        if (sameExistingFile(target, prior.target)) {
          throw new UsageConfigError(`refusing to write colliding parity output paths: ${name} (${target}) is the same file as ${prior.name} (${prior.target})`);
        }
      }
      seen.set(key, { name, target });
    }
    if (typeof opts.inputFilePath === 'string' && opts.inputFilePath.trim() !== '') {
      const inputPath = path.resolve(opts.inputFilePath);
      const inputKey = canonicalizePathForGuardNative(inputPath).toLowerCase();
      for (const [name, target] of targets) {
        if (canonicalizePathForGuardNative(target).toLowerCase() === inputKey || sameExistingFile(target, inputPath)) {
          throw new UsageConfigError(`refusing to overwrite input-protected path: ${target} (${name} matches parity input file ${inputPath})`);
        }
      }
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outPaths.reportPath, stableStringify(summary) + '\n');
    fs.writeFileSync(outPaths.markdownPath, markdown);
    fs.writeFileSync(outPaths.htmlPath, html);
  }

  return { summary, matrix, markdown, html, exitCode, outPaths };
}

/**
 * Fold already-run matrix cells (as returned by `runVisualDiffMatrix`:
 * `{ summary, cells: [{ gameId, label, viewport, result }] }`, where
 * `result` is a `runVisualDiffCompare` result carrying the additive
 * `sampleReport`/`sampleExitCode` fields) into a parity summary.
 * Pure: no I/O, no capture. Missing evidence fails closed per cell.
 */
export function buildParityFromMatrixResult(matrixResult = {}, options = {}) {
  const mr = isObjectLike(matrixResult) ? matrixResult : {};
  const opts = isObjectLike(options) ? options : {};
  const rawCells = Array.isArray(mr.cells) ? mr.cells : [];
  const cells = rawCells.map((entry) => {
    const e = isObjectLike(entry) ? entry : {};
    const result = isObjectLike(e.result) ? e.result : null;
    const label = e.label ?? (result && result.report ? result.report.label : null) ?? null;
    return {
      gameId: e.gameId ?? (result && result.report ? result.report.gameId : null),
      label,
      viewport: e.viewport ?? (result && result.report ? result.report.requestedViewport || result.report.viewport : null),
      sampleReport: result ? result.sampleReport ?? null : null,
      sampleExitCode: result ? result.sampleExitCode : undefined,
      originalBytes: result ? result.originalBytes : null,
      airBytes: result ? result.airBytes : null,
      visualReport: result && isObjectLike(result.report) ? result.report : undefined,
      thresholds: opts.thresholds,
      tolerance: opts.tolerance,
      tileSize: opts.tileSize,
      topRegions: opts.topRegions,
      maskRegions: opts.maskRegions,
    };
  });
  return buildParitySummary(cells, { thresholds: opts.thresholds });
}

export function parseParityArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const consume = () => {
      if (inline !== undefined) return inline;
      i += 1;
      const v = argv[i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--input': options.input = consume(); break;
      case '--input-file': options.inputFile = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--report': options.reportPath = consume(); break;
      case '--markdown': options.markdownPath = consume(); break;
      case '--html': options.htmlPath = consume(); break;
      case '--thresholds': options.thresholdsJson = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  if (options.input !== undefined && options.inputFile !== undefined) {
    throw new Error('--input and --input-file are mutually exclusive; pass only one');
  }
  if (positional.length > 1) {
    throw new Error(`expected at most one positional <out-dir>, got ${positional.length}`);
  }
  if (positional.length > 0) options.positional = positional;
  if (options.positional && options.positional.length > 0) {
    if (options.outDir) throw new Error('positional outDir and --out-dir both given; pass only one');
    options.outDir = options.positional[0];
  }
  return options;
}

export function formatParityHelp() {
  return [
    'Usage: node tools/air-visual-diff/parity.mjs --input <json|@file> [options]',
    '  --input <json|@file>    Parity input JSON string, or @<file> to read JSON from a file:',
    '                          {"cells":[{"gameId":"brick-breaker","viewport":{"width":1000,"height":900,"dpr":1},"sampleReport":{...},"sampleExitCode":0,"originalBytesB64":"...","airBytesB64":"..."}]}',
    '                          (viewport may also be "WxH@dpr"; label defaults to WxH@dpr; originalBytes/airBytes accept base64 too)',
    '  --input-file <file>     Read the parity input JSON from a file instead of --input (mutually exclusive with --input)',
    '  --out-dir <dir>         Parity output directory inside an out/ directory (default: out/air-parity; reports/ and non-out paths refused)',
    '  --report <file>         Parity report JSON path (default: <out-dir>/parity-report.json)',
    '  --markdown <file>       Parity Markdown summary path (default: <out-dir>/parity-report.md)',
    '  --html <file>           Parity HTML summary path (default: <out-dir>/parity-report.html)',
    '  --thresholds <json>     Threshold ladder JSON object (keys: maxDiffPixels, maxDiffRatio, maxChannelDiff, maxInkMass, maxHotspotTiles, tolerance;',
    '                          overrides input.thresholds for cells without cell.thresholds; default: strict-zero sample-gate defaults, pixel-identical required).',
    '                          There is no scalar --tolerance flag in this CLI: put {"tolerance":N} inside --thresholds or cell.thresholds.',
    '  --game-dir <dir>        Explicit game site directory (path-guard protection scope)',
    '  --games-root <dir>      Games root directory (path-guard protection scope)',
    '  <out-dir>               Positional alias for --out-dir (refused when --out-dir is also given or multiple positionals given)',
    'Notes:',
    '  - Parity verdict is visual AND sample gate per cell. A supplied visualReport must be schema air-visual-diff/1 and pass the resolved parity ladder on its diff stats.',
    '  - Matrix --parity (node tools/air-visual-diff/matrix.mjs --parity) folds live compare results directly without base64; it requires AIR sample-runner capture (fails closed with --no-air or offline --pairs).',
    '  - Sample gate evaluates unmasked pixels; maskRegions on parity cells fails closed with an explicit reason.',
    '  - result.matrix from runParityReport is the visual-only matrix rebuild; the unified verdict is summary (parity-report.json).',
    '  - Reports contain no timestamps; windowValid=false and perfClaim=false always (functional pixel gate, never a performance window).',
    'Exit codes: 0 = every cell passed visual AND sample gate, 1 = FAIL (fail-closed, reports still written), 2 = usage/config refusal (bad args, malformed JSON including --thresholds, unreadable input file, refused/colliding/aliased output paths; nothing written).',
  ].join('\n');
}

function readParityInputSource(options) {
  const readText = (filePath, label) => {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new UsageConfigError(`${label} must be a non-empty file path`);
    }
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new UsageConfigError(`${label} unreadable (${filePath}): ${errorMessage(err)}`);
    }
  };
  if (options.inputFile !== undefined) {
    return { text: readText(options.inputFile, '--input-file'), inputFilePath: path.resolve(options.inputFile) };
  }
  if (options.input !== undefined) {
    const raw = String(options.input);
    if (raw.startsWith('@')) {
      const filePath = raw.slice(1);
      return { text: readText(filePath, '--input @file'), inputFilePath: path.resolve(filePath) };
    }
    return { text: raw, inputFilePath: null };
  }
  throw new UsageConfigError('parity input required: pass --input <json|@file> or --input-file <file>');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseParityArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatParityHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatParityHelp());
      process.exit(0);
      return;
    }
    try {
      const source = readParityInputSource(options);
      let parsedInput;
      try {
        parsedInput = JSON.parse(source.text);
      } catch (err) {
        throw new UsageConfigError(`parity input JSON parse failed: ${errorMessage(err)}`);
      }
      let thresholds;
      if (options.thresholdsJson !== undefined) {
        try {
          thresholds = JSON.parse(options.thresholdsJson);
        } catch (err) {
          throw new UsageConfigError(`--thresholds JSON parse failed: ${errorMessage(err)}`);
        }
        if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
          throw new UsageConfigError('--thresholds must be a JSON object of threshold overrides');
        }
      }
      const outDir = options.outDir
        || (options.reportPath || options.markdownPath || options.htmlPath
          ? undefined
          : path.join(AUDIT_ROOT, 'out', 'air-parity'));
      const result = runParityReport(parsedInput, {
        outDir,
        reportPath: options.reportPath,
        markdownPath: options.markdownPath,
        htmlPath: options.htmlPath,
        gameDir: options.gameDir,
        gamesRoot: options.gamesRoot,
        inputFilePath: source.inputFilePath,
        thresholds,
      });
      console.log(stableStringify({
        pass: result.summary.pass,
        ok: result.summary.ok,
        windowValid: result.summary.windowValid,
        perfClaim: result.summary.perfClaim,
        exitCode: result.exitCode,
        schema: result.summary.schema,
        cellCount: result.summary.cellCount,
        passedCells: result.summary.passedCells,
        failedCells: result.summary.failedCells,
        failedChecks: result.summary.failedChecks,
        thresholds: result.summary.thresholds,
        worstCell: result.summary.worstCell,
        reasons: result.summary.reasons.slice(0, 10),
        reportPath: result.outPaths ? result.outPaths.reportPath : null,
        markdownPath: result.outPaths ? result.outPaths.markdownPath : null,
        htmlPath: result.outPaths ? result.outPaths.htmlPath : null,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = errorMessage(err);
      if (err instanceof UsageConfigError
        || /refusing to write|refusing to overwrite|unknown argument|missing value|must be a|is required|duplicate parity|non-empty|valid base64/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
