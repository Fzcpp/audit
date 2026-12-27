/**
 * Multi-game / multi-viewport matrix runner for the AIR visual-diff tool (M608).
 *
 * Runs the existing single-cell orchestrator `runVisualDiffCompare`
 * (`compare.mjs`) once per (gameId x viewport) cell, sequentially and in a
 * deterministic order, and folds the per-cell reports into one deterministic
 * matrix summary (`air-visual-diff-matrix/1`). Capture/diff failures are
 * fail-closed per cell: the cell is recorded with `pass: false` and the run
 * continues; the matrix `pass` is false and the CLI exits 1 if any cell
 * failed. Usage/config defects (invalid game id, duplicate cell, malformed
 * viewport, colliding output layout) throw `UsageConfigError` before any
 * capture starts and write nothing (CLI exit 2 semantics inherited).
 *
 *   node tools/air-visual-diff/matrix.mjs --games brick-breaker,fruit-ninja
 *     --viewports 1000x900@1,800x600@1 [--out-dir <out/...>] [shared flags...]
 *
 * Per-cell options (mutually exclusive, both fail closed):
 *   - Capture mode (default): every cell captures via the injected/default
 *     Chrome CDP + AIR sample runner. `--no-air` and `--url` are forwarded
 *     to every cell; each cell's AIR sample-runner report path is redirected
 *     into its cell directory and forwarded with the compare call (the
 *     runner's per-game default would collide across viewports).
 *   - Offline mode: `--pairs` JSON map `{"<gameId>|<W>x<H>@<dpr>": {"original": png, "air": png}}`
 *     (or a JSON file path via `--pairs-file`) supplies both screenshots per
 *     cell; cells missing from the map fail closed without launching Chrome.
 *     `--original/--air` from `compare.mjs` are not accepted here.
 *
 * Outputs: each cell writes under `<outDir>/<gameId>/<label>/` via the normal
 * compare guards (label = `WxH at dpr`, e.g. `1000x900@1`); the matrix report
 * and HTML summary land at `<outDir>/matrix-report.json` / `matrix-report.html`.
 * The summary contains no timestamps, no absolute host paths and no random
 * values: cells are sorted by (gameId, width, height, dpr), keys are sorted
 * by `stableStringify`, and totals are order-independent aggregates.
 *
 * Opt-in `--parity` (M666, M681 docs): folds each cell's AIR sample-runner
 * report (`sampleReport`/`sampleExitCode` from compare) through the sample gate
 * and sets cell `pass` = visual AND sample gate. Writes `parity-report.json`,
 * `.md`, `.html` at `<outDir>` and embeds `summary.parity`. Without `--parity`
 * every summary field, artifact and verdict is unchanged. `--parity-*` path
 * overrides require `--parity` (exit 2 otherwise). Because sample-gate runner
 * checks need an AIR runner report, `--parity` fails closed under `--no-air` or
 * offline `--pairs`/`--pairs-file`. Sample gate evaluates unmasked pixels.
 *
 * In-process API: `runVisualDiffMatrix(options, deps)` injects `deps.runCompareFn`
 * (default `runVisualDiffCompare`) so tests never launch Chrome.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  runVisualDiffCompare,
  resolveCompareOutputPaths,
  assertComparePathsAllowed,
  UsageConfigError,
} from './compare.mjs';
import { canonicalizePathForGuardNative } from './capture.mjs';
import { assertVisualDiffPathAllowed } from './capture.mjs';
import { stableStringify } from './report.mjs';
import { aggregateTopRegions, countHotspotTiles } from './diff.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const MATRIX_SCHEMA = 'air-visual-diff-matrix/1';
export const MATRIX_SCHEMA_VERSION = 1;

const VIEWPORT_PATTERN = /^(\d+)x(\d+)@(\d+(?:\.\d+)?)$/;

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function wrapUsage(err) {
  if (err instanceof UsageConfigError) return err;
  return new UsageConfigError(err && err.message ? err.message : String(err));
}

/** Canonical cell label, e.g. `1000x900@1` (dpr rendered without trailing zeros). */
export function formatViewportLabel(viewport) {
  const dpr = Number(viewport.dpr);
  return `${viewport.width}x${viewport.height}@${Number.isInteger(dpr) ? String(dpr) : String(dpr)}`;
}

/**
 * Normalize one viewport spec: `{ width, height, dpr }` object, a
 * `WxH` / `WxH@dpr` string, or a `[width, height, dpr?]` array. Display
 * dimensions must be positive integers; dpr must be finite > 0.
 */
export function normalizeViewportSpec(raw, label = 'viewport') {
  let width;
  let height;
  let dpr;
  if (typeof raw === 'string') {
    const text = raw.trim();
    const m = VIEWPORT_PATTERN.exec(text) || /^(\d+)x(\d+)$/.exec(text);
    if (!m) {
      throw new UsageConfigError(`${label} must be "WxH" or "WxH@dpr" with positive integer dimensions, got ${JSON.stringify(raw)}`);
    }
    width = Number(m[1]);
    height = Number(m[2]);
    dpr = m[3] === undefined ? 1 : Number(m[3]);
  } else if (Array.isArray(raw)) {
    if (raw.length < 2 || raw.length > 3) {
      throw new UsageConfigError(`${label} array must be [width, height] or [width, height, dpr], got ${JSON.stringify(raw)}`);
    }
    width = Number(raw[0]);
    height = Number(raw[1]);
    dpr = raw.length === 3 ? Number(raw[2]) : 1;
  } else if (isObjectLike(raw)) {
    width = raw.width === undefined || raw.width === null ? 1000 : Number(raw.width);
    height = raw.height === undefined || raw.height === null ? 900 : Number(raw.height);
    dpr = raw.dpr === undefined || raw.dpr === null ? 1 : Number(raw.dpr);
  } else {
    throw new UsageConfigError(`${label} must be an object, "WxH[@dpr]" string, or [width, height, dpr?] array, got ${JSON.stringify(raw)}`);
  }
  if (!Number.isInteger(width) || width <= 0) {
    throw new UsageConfigError(`${label} width must be a positive integer, got ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new UsageConfigError(`${label} height must be a positive integer, got ${height}`);
  }
  if (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr <= 0) {
    throw new UsageConfigError(`${label} dpr must be a finite number > 0, got ${dpr}`);
  }
  return { width, height, dpr };
}

/**
 * Normalize the game list: array of ids or a comma-separated string.
 * Ids are validated with `validateGameId`; duplicates are a usage refusal.
 */
export function normalizeGameList(raw) {
  let entries;
  if (raw === undefined || raw === null) {
    entries = ['brick-breaker'];
  } else if (typeof raw === 'string') {
    entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(raw)) {
    entries = raw.map((v) => (typeof v === 'string' ? v.trim() : v)).filter((v) => v !== '');
  } else {
    throw new UsageConfigError(`games must be a comma-separated string or an array, got ${typeof raw}`);
  }
  if (entries.length === 0) {
    throw new UsageConfigError('games list must not be empty');
  }
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    let gameId;
    try {
      gameId = validateGameId(String(entry));
    } catch (err) {
      throw wrapUsage(err);
    }
    if (seen.has(gameId)) {
      throw new UsageConfigError(`duplicate game in matrix: ${gameId}`);
    }
    seen.add(gameId);
    out.push(gameId);
  }
  return out;
}

/**
 * Normalize the viewport list: array of specs/strings or a comma-separated
 * `WxH@dpr,...` string. Duplicate (width, height, dpr) cells are refused.
 */
export function normalizeViewportList(raw) {
  let entries;
  if (raw === undefined || raw === null) {
    entries = [{ width: 1000, height: 900, dpr: 1 }];
  } else if (typeof raw === 'string') {
    const text = raw.trim();
    entries = text === '' ? [] : text.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(raw)) {
    entries = raw;
  } else {
    throw new UsageConfigError(`viewports must be a comma-separated string or an array, got ${typeof raw}`);
  }
  if (entries.length === 0) {
    throw new UsageConfigError('viewports list must not be empty');
  }
  const seen = new Map();
  const out = [];
  for (const entry of entries) {
    const vp = normalizeViewportSpec(entry);
    const key = formatViewportLabel(vp);
    if (seen.has(key)) {
      throw new UsageConfigError(`duplicate viewport in matrix: ${key}`);
    }
    seen.set(key, vp);
    out.push(vp);
  }
  return out;
}

function compareCells(a, b) {
  const gameA = a && typeof a.gameId === 'string' ? a.gameId : '';
  const gameB = b && typeof b.gameId === 'string' ? b.gameId : '';
  if (gameA !== gameB) return gameA < gameB ? -1 : 1;
  const vpA = a && isObjectLike(a.viewport) ? a.viewport : {};
  const vpB = b && isObjectLike(b.viewport) ? b.viewport : {};
  const numOrMax = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER);
  if (numOrMax(vpA.width) !== numOrMax(vpB.width)) return numOrMax(vpA.width) - numOrMax(vpB.width);
  if (numOrMax(vpA.height) !== numOrMax(vpB.height)) return numOrMax(vpA.height) - numOrMax(vpB.height);
  if (numOrMax(vpA.dpr) !== numOrMax(vpB.dpr)) return numOrMax(vpA.dpr) - numOrMax(vpB.dpr);
  const labelA = a && typeof a.label === 'string' ? a.label : '';
  const labelB = b && typeof b.label === 'string' ? b.label : '';
  return labelA < labelB ? -1 : labelA > labelB ? 1 : 0;
}

/**
 * Sort cell-like rows deterministically by (gameId, width, height, dpr,
 * label). Missing viewports sort last within their game. The input array
 * is copied, never mutated. Rows tying on all five keys break ties by their
 * canonical `stableStringify` (computed once per row, O(n) stringifies), so
 * permuting equal-key inputs never changes the sorted output order.
 */
export function sortMatrixCells(cells = []) {
  const list = Array.isArray(cells) ? [...cells] : [];
  const tieKeys = new Map();
  for (const item of list) {
    if (tieKeys.has(item)) continue;
    let key = '';
    try { key = stableStringify(item); } catch { key = ''; }
    tieKeys.set(item, key);
  }
  list.sort((a, b) => {
    const gameA = a && typeof a.gameId === 'string' ? a.gameId : '';
    const gameB = b && typeof b.gameId === 'string' ? b.gameId : '';
    if (gameA !== gameB) return gameA < gameB ? -1 : 1;
    const vpA = a && isObjectLike(a.viewport) ? a.viewport : {};
    const vpB = b && isObjectLike(b.viewport) ? b.viewport : {};
    const wA = typeof vpA.width === 'number' ? vpA.width : Number.MAX_SAFE_INTEGER;
    const wB = typeof vpB.width === 'number' ? vpB.width : Number.MAX_SAFE_INTEGER;
    if (wA !== wB) return wA - wB;
    const hA = typeof vpA.height === 'number' ? vpA.height : Number.MAX_SAFE_INTEGER;
    const hB = typeof vpB.height === 'number' ? vpB.height : Number.MAX_SAFE_INTEGER;
    if (hA !== hB) return hA - hB;
    const dA = typeof vpA.dpr === 'number' ? vpA.dpr : Number.MAX_SAFE_INTEGER;
    const dB = typeof vpB.dpr === 'number' ? vpB.dpr : Number.MAX_SAFE_INTEGER;
    if (dA !== dB) return dA - dB;
    const labelA = a && typeof a.label === 'string' ? a.label : '';
    const labelB = b && typeof b.label === 'string' ? b.label : '';
    if (labelA !== labelB) return labelA < labelB ? -1 : 1;
    const tieA = tieKeys.get(a) || '';
    const tieB = tieKeys.get(b) || '';
    return tieA < tieB ? -1 : tieA > tieB ? 1 : 0;
  });
  return list;
}

/**
 * Build the deterministic cell plan: cartesian product of games x viewports,
 * sorted by (gameId, width, height, dpr). Each cell carries its `label`.
 */
export function buildMatrixPlan(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const games = normalizeGameList(opts.games !== undefined ? opts.games : opts.gameId);
  const viewports = normalizeViewportList(opts.viewports);
  const cells = [];
  for (const gameId of games) {
    for (const viewport of viewports) {
      cells.push({ gameId, viewport, label: formatViewportLabel(viewport) });
    }
  }
  cells.sort(compareCells);
  return cells;
}

/**
 * Resolve matrix output paths: per-cell dirs under `<outDir>/<gameId>/<label>`
 * plus the matrix report/HTML at the outDir root. Defaults to
 * `<audit>/out/air-visual-diff-matrix`.
 */
export function resolveMatrixOutputPaths(options = {}, plan = null) {
  const opts = isObjectLike(options) ? options : {};
  const outDir = path.resolve(
    opts.outDir || path.join(AUDIT_ROOT, 'out', 'air-visual-diff-matrix'),
  );
  const cells = plan || buildMatrixPlan(opts);
  // In capture mode each cell's AIR sample-runner report is redirected into
  // its own cell directory (`air-sample-report.json`): the runner's default
  // per-game report path is shared across viewports of the same game and
  // would otherwise collide (and silently overwrite) between cells. A
  // caller-supplied `airRunnerReportPath` is honored as-is; with more than
  // one cell every cell then claims the same target and the pre-flight
  // collision guard refuses it (single-cell plans only).
  const captureMode = opts.noAir !== true && !opts.pairs && !opts.pairsFile;
  const cellPaths = cells.map((cell) => {
    const cellOutDir = path.join(outDir, cell.gameId, cell.label);
    const paths = resolveCompareOutputPaths({
      gameId: cell.gameId,
      outDir: cellOutDir,
      ...(captureMode
        ? { airRunnerReportPath: opts.airRunnerReportPath
          ? path.resolve(opts.airRunnerReportPath)
          : path.join(cellOutDir, 'air-sample-report.json') }
        : {}),
    });
    return { cell, outDir: cellOutDir, paths };
  });
  return {
    outDir,
    reportPath: path.resolve(opts.matrixReportPath || path.join(outDir, 'matrix-report.json')),
    htmlPath: path.resolve(opts.matrixHtmlPath || path.join(outDir, 'matrix-report.html')),
    markdownPath: path.resolve(opts.matrixMarkdownPath || path.join(outDir, 'matrix-report.md')),
    parityReportPath: path.resolve(opts.matrixParityReportPath || path.join(outDir, 'parity-report.json')),
    parityMarkdownPath: path.resolve(opts.matrixParityMarkdownPath || path.join(outDir, 'parity-report.md')),
    parityHtmlPath: path.resolve(opts.matrixParityHtmlPath || path.join(outDir, 'parity-report.html')),
    cells: cellPaths,
  };
}

function canonicalGuardKey(targetPath) {
  return canonicalizePathForGuardNative(targetPath).toLowerCase();
}

/**
 * Pre-flight every output path (matrix report/HTML + every per-cell compare
 * target) before any capture starts. Collisions between distinct matrix
 * outputs — including a per-cell target aliasing the matrix report — are
 * usage refusals. Returns the resolved paths.
 */
export function assertMatrixPathsAllowed(options = {}, matrixPaths = null) {
  const opts = isObjectLike(options) ? options : {};
  const paths = matrixPaths || resolveMatrixOutputPaths(opts);
  if (opts.parity !== true) {
    for (const key of ['matrixParityReportPath', 'matrixParityMarkdownPath', 'matrixParityHtmlPath']) {
      if (opts[key] !== undefined && opts[key] !== null) {
        throw new UsageConfigError(`--parity-report/--parity-markdown/--parity-html require --parity (${key} given without --parity)`);
      }
    }
  }
  assertVisualDiffPathAllowed(paths.reportPath, guardOptionsFor(opts));
  assertVisualDiffPathAllowed(paths.htmlPath, guardOptionsFor(opts));
  if (paths.markdownPath) assertVisualDiffPathAllowed(paths.markdownPath, guardOptionsFor(opts));
  if (opts.parity === true) {
    assertVisualDiffPathAllowed(paths.parityReportPath, guardOptionsFor(opts));
    assertVisualDiffPathAllowed(paths.parityMarkdownPath, guardOptionsFor(opts));
    assertVisualDiffPathAllowed(paths.parityHtmlPath, guardOptionsFor(opts));
  }

  const seen = new Map();
  const claim = (name, target) => {
    const key = canonicalGuardKey(target);
    if (seen.has(key)) {
      const prior = seen.get(key);
      throw new UsageConfigError(`refusing to write colliding matrix output paths: ${name} (${target}) collides with ${prior.name} (${prior.target})`);
    }
    seen.set(key, { name, target });
  };
  claim('matrix-report', paths.reportPath);
  claim('matrix-html', paths.htmlPath);
  if (paths.markdownPath) claim('matrix-markdown', paths.markdownPath);
  if (opts.parity === true) {
    claim('parity-report', paths.parityReportPath);
    claim('parity-markdown', paths.parityMarkdownPath);
    claim('parity-html', paths.parityHtmlPath);
  }
  for (const { cell, paths: cellPaths } of paths.cells) {
    const prefix = `${cell.gameId}/${cell.label}`;
    claim(`${prefix}/report`, cellPaths.reportPath);
    claim(`${prefix}/html`, cellPaths.htmlPath);
    claim(`${prefix}/original-out`, cellPaths.originalOutPath);
    claim(`${prefix}/air-out`, cellPaths.airOutPath);
    claim(`${prefix}/diff-out`, cellPaths.diffOutPath);
    claim(`${prefix}/triptych-out`, cellPaths.triptychOutPath);
    claim(`${prefix}/hotspot-sheet-out`, cellPaths.hotspotSheetOutPath);
    // The sample runner's default report path is shared across games with the
    // same id; only claim it when this matrix actually invokes the runner
    // (capture modes), matching assertComparePathsAllowed's offline/noAir skip.
    if (cellPaths.sampleRunnerReportPath && opts.noAir !== true && !offlinePairsActive(opts)) {
      claim(`${prefix}/air-runner-report`, cellPaths.sampleRunnerReportPath);
    }
    assertComparePathsAllowed({ ...opts, gameId: cell.gameId, outDir: cellPaths.outDir }, cellPaths);
  }
  return paths;
}

function guardOptionsFor(opts) {
  return { gameId: opts.gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
}

function offlinePairsActive(opts) {
  return Boolean(opts && (opts.pairs || opts.pairsFile));
}

/**
 * Parse the offline pairs map. Accepts a JSON string or an already-parsed
 * object keyed by `"<gameId>|<label>"` (label = `WxH@dpr`) with
 * `{ original, air }` PNG path values. Keys are normalized through
 * `normalizeViewportSpec` so `1000x900` and `1000x900@1` address one cell.
 * Unknown keys are usage refusals (fail closed on typos).
 */
export function parseMatrixPairs(raw, plan) {
  if (raw === undefined || raw === null || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new UsageConfigError(`pairs JSON parse failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  if (!isObjectLike(parsed) || Array.isArray(parsed)) {
    throw new UsageConfigError('pairs must be a JSON object keyed by "<gameId>|<WxH@dpr>"');
  }
  const planKeys = new Map(plan.map((c) => [`${c.gameId}|${c.label}`, c]));
  const out = new Map();
  for (const [rawKey, value] of Object.entries(parsed)) {
    const sep = rawKey.indexOf('|');
    if (sep <= 0 || sep === rawKey.length - 1) {
      throw new UsageConfigError(`pairs key must be "<gameId>|<WxH@dpr>", got ${JSON.stringify(rawKey)}`);
    }
    const gameId = rawKey.slice(0, sep);
    let viewport;
    try {
      validateGameId(gameId);
      viewport = normalizeViewportSpec(rawKey.slice(sep + 1), `pairs key ${JSON.stringify(rawKey)} viewport`);
    } catch (err) {
      throw wrapUsage(err);
    }
    const key = `${gameId}|${formatViewportLabel(viewport)}`;
    if (!planKeys.has(key)) {
      throw new UsageConfigError(`pairs key ${JSON.stringify(rawKey)} does not match any matrix cell`);
    }
    if (out.has(key)) {
      throw new UsageConfigError(`duplicate pairs entry after normalization: ${key}`);
    }
    if (!isObjectLike(value) || typeof value.original !== 'string' || value.original.trim() === ''
      || typeof value.air !== 'string' || value.air.trim() === '') {
      throw new UsageConfigError(`pairs entry ${key} must carry non-empty "original" and "air" PNG paths`);
    }
    out.set(key, { original: value.original, air: value.air });
  }
  return out;
}

function readPairsFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new UsageConfigError(`pairs file unreadable: ${err && err.message ? err.message : String(err)}`);
  }
  return text;
}

/**
 * Fold per-cell results into the deterministic matrix summary. Pure function
 * of its inputs (no clock, no paths beyond caller-supplied cell reports).
 * `cells`: `[{ gameId, label, viewport, status, report?, error? }]` where
 * `status` is `pass` | `fail`. Totals are order-independent aggregates;
 * `worstCell` is the failing-or-worst cell by (pass asc, diffPixels desc,
 * gameId, label) and is `null` only for an empty matrix.
 */
export function buildMatrixSummary(cells = []) {
  const list = Array.isArray(cells) ? cells : [];
  const rows = list.map((cell) => {
    const report = isObjectLike(cell.report) ? cell.report : null;
    const summary = report && isObjectLike(report.summary) ? report.summary : null;
    const hotspotTiles = typeof (summary && summary.hotspotTiles) === 'number'
      ? summary.hotspotTiles
      : (report && Array.isArray(report.tiles) ? countHotspotTiles({ tiles: report.tiles }) : null);
    return {
      gameId: cell.gameId,
      label: typeof cell.label === 'string' && cell.label
        ? cell.label
        : (isObjectLike(cell.viewport) ? formatViewportLabel(cell.viewport) : null),
      viewport: cell.viewport,
      status: cell.status,
      pass: report ? report.pass === true : false,
      identical: summary ? summary.identical === true : null,
      diffPixels: summary ? (typeof summary.diffPixels === 'number' ? summary.diffPixels : null) : null,
      diffRatio: summary ? (typeof summary.diffRatio === 'number' ? summary.diffRatio : null) : null,
      inkMass: summary ? (typeof summary.inkMass === 'number' ? summary.inkMass : null) : null,
      maxChannelDiff: summary ? (typeof summary.maxChannelDiff === 'number' ? summary.maxChannelDiff : null) : null,
      hotspotTiles,
      topRegionCount: report && Array.isArray(report.topRegions) ? report.topRegions.length : 0,
      reasons: report && Array.isArray(report.reasons) ? [...report.reasons] : (cell.error ? [String(cell.error)] : []),
    };
  });
  const sortedRows = sortMatrixCells(rows);
  rows.length = 0;
  rows.push(...sortedRows);
  const aggregatedTopRegions = aggregateTopRegions(
    list.map((cell) => ({
      gameId: cell.gameId,
      label: typeof cell.label === 'string' && cell.label
        ? cell.label
        : (isObjectLike(cell.viewport) ? formatViewportLabel(cell.viewport) : null),
      topRegions: isObjectLike(cell.report) && Array.isArray(cell.report.topRegions) ? cell.report.topRegions : [],
    })),
    100,
  ).map((region) => {
    const source = isObjectLike(region) ? region : {};
    return {
      gameId: source.gameId === undefined ? null : source.gameId,
      label: source.label === undefined ? null : source.label,
      index: source.index === undefined ? null : source.index,
      row: source.row === undefined ? null : source.row,
      column: source.column === undefined ? null : source.column,
      x: source.x === undefined ? null : source.x,
      y: source.y === undefined ? null : source.y,
      width: source.width === undefined ? null : source.width,
      height: source.height === undefined ? null : source.height,
      diffPixels: source.diffPixels === undefined ? 0 : source.diffPixels,
      diffRatio: source.diffRatio === undefined ? null : source.diffRatio,
      maxChannelDiff: source.maxChannelDiff === undefined ? 0 : source.maxChannelDiff,
      inkMass: source.inkMass === undefined ? null : source.inkMass,
    };
  });
  const passed = rows.filter((r) => r.pass).length;
  const identicalCount = rows.filter((r) => r.identical === true).length;
  let totalDiffPixels = 0;
  let maxDiffRatio = null;
  let maxInkMass = null;
  for (const row of rows) {
    if (typeof row.diffPixels === 'number') totalDiffPixels += row.diffPixels;
    if (typeof row.diffRatio === 'number' && (maxDiffRatio === null || row.diffRatio > maxDiffRatio)) maxDiffRatio = row.diffRatio;
    if (typeof row.inkMass === 'number' && (maxInkMass === null || row.inkMass > maxInkMass)) maxInkMass = row.inkMass;
  }
  const cellKey = (r) => `${r.gameId}|${r.label}`;
  let worstCell = null;
  if (rows.length > 0) {
    const ranked = [...rows].sort((a, b) => {
      const passDelta = (a.pass ? 1 : 0) - (b.pass ? 1 : 0);
      if (passDelta !== 0) return passDelta;
      const diffA = a.diffPixels === null ? -1 : a.diffPixels;
      const diffB = b.diffPixels === null ? -1 : b.diffPixels;
      if (diffB !== diffA) return diffB - diffA;
      const ka = cellKey(a);
      const kb = cellKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    worstCell = cellKey(ranked[0]);
  }
  const allPass = rows.length > 0 && rows.every((r) => r.pass);
  return {
    schema: MATRIX_SCHEMA,
    schemaVersion: MATRIX_SCHEMA_VERSION,
    pass: allPass,
    ok: allPass,
    windowValid: false,
    perfClaim: false,
    cellCount: rows.length,
    passedCells: passed,
    failedCells: rows.length - passed,
    identicalCells: identicalCount,
    totalDiffPixels,
    maxDiffRatio,
    maxInkMass,
    worstCell,
    totalHotspotTiles: rows.reduce((sum, r) => sum + (typeof r.hotspotTiles === 'number' ? r.hotspotTiles : 0), 0),
    aggregatedTopRegions,
    cells: rows,
    reasons: allPass ? [] : [`matrix failed: ${rows.length - passed} of ${rows.length} cell(s) failed`],
  };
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

function formatMatrixNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a';
}

function formatMatrixRatio(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : 'n/a';
}

/** Deterministic Markdown summary for a matrix summary object. */
export function buildMatrixMarkdownReport(summary) {
  const s = isObjectLike(summary) ? summary : buildMatrixSummary([]);
  const cells = sortMatrixCells(Array.isArray(s.cells) ? s.cells : []);
  const lines = [];
  lines.push('# AIR visual diff matrix');
  lines.push('');
  lines.push(`- schema: ${s.schema || MATRIX_SCHEMA}`);
  lines.push(`- pass: ${s.pass === true} · windowValid=false · perfClaim=false`);
  lines.push(`- cells: ${formatMatrixNumber(s.cellCount)} (${formatMatrixNumber(s.passedCells)} passed, ${formatMatrixNumber(s.failedCells)} failed) · identical ${formatMatrixNumber(s.identicalCells)} · totalDiffPixels ${formatMatrixNumber(s.totalDiffPixels)} · totalHotspotTiles ${formatMatrixNumber(s.totalHotspotTiles)} · worstCell ${escapeMarkdownCell(s.worstCell || 'n/a')}`);
  lines.push('');
  lines.push('| game | viewport | status | pass | identical | diffPixels | diffRatio | inkMass | hotspotTiles |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  if (cells.length === 0) {
    lines.push('| no cells | | | | | | | | |');
  }
  for (const c of cells) {
    lines.push(`| ${escapeMarkdownCell(c.gameId ?? 'n/a')} | ${escapeMarkdownCell(c.label ?? 'n/a')} | ${escapeMarkdownCell(c.status ?? 'n/a')} | ${c.pass ? 'yes' : 'no'} | ${c.identical === null || c.identical === undefined ? 'n/a' : (c.identical ? 'yes' : 'no')} | ${formatMatrixNumber(c.diffPixels)} | ${formatMatrixRatio(c.diffRatio)} | ${formatMatrixRatio(c.inkMass)} | ${formatMatrixNumber(c.hotspotTiles)} |`);
  }
  const topRegions = Array.isArray(s.aggregatedTopRegions) ? s.aggregatedTopRegions : [];
  lines.push('');
  lines.push('## Aggregated top regions');
  lines.push('');
  if (topRegions.length > 0) {
    lines.push('| game | viewport | tile | origin | size | diffPixels | diffRatio | maxChannelDiff |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const t of topRegions) {
      lines.push(`| ${escapeMarkdownCell(t.gameId ?? 'n/a')} | ${escapeMarkdownCell(t.label ?? 'n/a')} | ${escapeMarkdownCell(formatMatrixNumber(t.index))} | ${escapeMarkdownCell(`${formatMatrixNumber(t.x)},${formatMatrixNumber(t.y)}`)} | ${escapeMarkdownCell(`${formatMatrixNumber(t.width)}x${formatMatrixNumber(t.height)}`)} | ${formatMatrixNumber(t.diffPixels)} | ${formatMatrixRatio(t.diffRatio)} | ${formatMatrixNumber(t.maxChannelDiff)} |`);
    }
  } else {
    lines.push('no differing tiles');
  }
  const reasons = Array.isArray(s.reasons) ? s.reasons : [];
  if (reasons.length > 0) {
    lines.push('');
    lines.push('## Reasons');
    lines.push('');
    for (const reason of reasons) lines.push(`- ${escapeMarkdownCell(reason)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Deterministic self-contained HTML summary for a matrix summary object. */
export function buildMatrixHtmlReport(summary) {
  const s = isObjectLike(summary) ? summary : buildMatrixSummary([]);
  const sortedCells = sortMatrixCells(Array.isArray(s.cells) ? s.cells : []);
  const rows = sortedCells.map((c) => [
    c.gameId,
    c.label,
    c.status,
    c.pass ? 'yes' : 'no',
    c.identical === null || c.identical === undefined ? 'n/a' : (c.identical ? 'yes' : 'no'),
    formatMatrixNumber(c.diffPixels),
    formatMatrixRatio(c.diffRatio),
    formatMatrixRatio(c.inkMass),
    formatMatrixNumber(c.hotspotTiles),
  ]);
  const bodyRows = rows.length > 0
    ? rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')
    : '<tr><td colspan="9">no cells</td></tr>';
  const reasons = (Array.isArray(s.reasons) ? s.reasons : []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>AIR visual diff matrix</title>',
    '<style>',
    'body{font-family:system-ui,sans-serif;background:#0f141a;color:#e6edf3;margin:24px}',
    'table{border-collapse:collapse;font-size:13px} th,td{border:1px solid #33404f;padding:4px 8px;text-align:left}',
    '</style>',
    '</head>',
    '<body>',
    '<h1>AIR visual diff matrix</h1>',
    `<p>schema ${escapeHtml(s.schema)} · pass ${escapeHtml(String(s.pass))} · cells ${escapeHtml(formatMatrixNumber(s.cellCount))} (${escapeHtml(formatMatrixNumber(s.passedCells))} passed, ${escapeHtml(formatMatrixNumber(s.failedCells))} failed) · identical ${escapeHtml(formatMatrixNumber(s.identicalCells))} · totalDiffPixels ${escapeHtml(formatMatrixNumber(s.totalDiffPixels))} · totalHotspotTiles ${escapeHtml(formatMatrixNumber(s.totalHotspotTiles))} · worstCell ${escapeHtml(s.worstCell || 'n/a')} · windowValid=false · perfClaim=false</p>`,
    `<table><tr><th>game</th><th>viewport</th><th>status</th><th>pass</th><th>identical</th><th>diffPixels</th><th>diffRatio</th><th>inkMass</th><th>hotspotTiles</th></tr>${bodyRows}</table>`,
    reasons ? `<h2>Reasons</h2><ul>${reasons}</ul>` : '',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Run the whole matrix. Returns `{ summary, exitCode, outPaths, cells }`
 * where `cells` carries the per-cell compare results. Throws only on
 * usage/config refusal (exit-2 class) before any capture; per-cell
 * capture/diff failures fail closed into the summary (`pass: false`,
 * exitCode 1) and the run continues with the remaining cells.
 *
 * `deps.runCompareFn` defaults to `runVisualDiffCompare` and is injectable
 * so tests run hermetically without launching Chrome.
 */
export async function runVisualDiffMatrix(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const plan = buildMatrixPlan(opts);

  let pairs = null;
  const pairsSource = opts.pairs !== undefined && opts.pairs !== null && opts.pairs !== ''
    ? opts.pairs
    : (opts.pairsFile ? readPairsFile(opts.pairsFile) : null);
  if (pairsSource !== null && pairsSource !== undefined) {
    pairs = parseMatrixPairs(pairsSource, plan);
  }
  const offlineMode = pairs !== null;
  if (!offlineMode && (opts.originalPath || opts.airPath)) {
    throw new UsageConfigError('--original/--air are single-cell options; use --pairs/--pairs-file for matrix offline mode');
  }

  let matrixPaths;
  try {
    matrixPaths = resolveMatrixOutputPaths(opts, plan);
    assertMatrixPathsAllowed(opts, matrixPaths);
  } catch (err) {
    throw wrapUsage(err);
  }

  const runCompareFn = (deps && typeof deps.runCompareFn === 'function') ? deps.runCompareFn : runVisualDiffCompare;
  const passthrough = {};
  for (const key of [
    'gameDir', 'gamesRoot', 'url', 'chromePath', 'tolerance', 'tileSize', 'topRegions',
    'diffAmplify', 'hotspotSheetTiles',
    'timeoutMs', 'settleMs', 'minFrames', 'waitForExpression', 'label', 'notes',
    'noAir', 'keepProfile', 'ignoreBrowserLocks', 'systemFonts', 'fontsDir',
    'env', 'existsSync', 'statSync', 'consoleErrorAllowlist', 'scriptErrors',
  ]) {
    if (opts[key] !== undefined) passthrough[key] = opts[key];
  }
  if (opts.maskRegions !== undefined) passthrough.maskRegions = opts.maskRegions;
  if (opts.thresholds !== undefined) passthrough.thresholds = opts.thresholds;
  const cellDeps = deps && isObjectLike(deps) ? deps : {};

  const cellReports = [];
  const cellResults = [];
  // Forward the resolved per-cell runner-report path with every cell's
  // compare call. `resolveMatrixOutputPaths` already redirected it into the
  // cell directory (capture mode only); without this override the compare
  // re-resolves the shared per-game default for every viewport and the
  // viewports of one game overwrite a single shared runner report.
  for (const { cell, outDir, paths } of matrixPaths.cells) {
    const baseOptions = {
      ...passthrough,
      gameId: cell.gameId,
      width: cell.viewport.width,
      height: cell.viewport.height,
      dpr: cell.viewport.dpr,
      outDir,
      ...(paths.airRunnerReportPath ? { airRunnerReportPath: paths.airRunnerReportPath } : {}),
    };
    let result = null;
    let cellError = null;
    try {
      if (offlineMode) {
        const pair = pairs.get(`${cell.gameId}|${cell.label}`);
        if (!pair) {
          cellReports.push({
            gameId: cell.gameId,
            label: cell.label,
            viewport: cell.viewport,
            status: 'fail',
            error: `no offline pair for cell ${cell.gameId}|${cell.label} (fail-closed)`,
          });
          cellResults.push(null);
          continue;
        }
        result = await runCompareFn({ ...baseOptions, originalPath: pair.original, airPath: pair.air }, cellDeps);
      } else {
        result = await runCompareFn(baseOptions, cellDeps);
      }
    } catch (err) {
      // A UsageConfigError mid-matrix (e.g. a losing pair file) must not be
      // swallowed into a green summary: rethrow fail-closed. Any other error
      // is a per-cell failure recorded with evidence.
      if (err instanceof UsageConfigError) throw err;
      cellError = err && err.message ? String(err.message) : String(err);
    }
    if (result && isObjectLike(result.report)) {
      cellReports.push({
        gameId: cell.gameId,
        label: cell.label,
        viewport: cell.viewport,
        status: result.report.pass === true ? 'pass' : 'fail',
        report: result.report,
      });
      cellResults.push(result);
    } else {
      cellReports.push({
        gameId: cell.gameId,
        label: cell.label,
        viewport: cell.viewport,
        status: 'fail',
        error: cellError || 'compare returned no report (fail-closed)',
      });
      cellResults.push(result || null);
    }
  }

  // Opt-in parity fold (M666): AND the per-cell sample-gate verdicts
  // (from the additive compare `sampleReport`/`sampleExitCode` fields)
  // into the matrix verdict. Loaded dynamically so parity.mjs can import
  // this module's builders without a static cycle. Without --parity the
  // summary, artifacts, and exit code are exactly as before.
  let parity = null;
  if (opts.parity === true) {
    const parityMod = await import('./parity.mjs');
    parity = parityMod.buildParityFromMatrixResult({
      cells: cellResults.map((result, i) => ({
        gameId: plan[i].gameId, label: plan[i].label, viewport: plan[i].viewport, result,
      })),
    }, { thresholds: opts.thresholds, tolerance: opts.tolerance, tileSize: opts.tileSize, topRegions: opts.topRegions, maskRegions: opts.maskRegions });
    const parityByKey = new Map(parity.cells.map((r) => [`${r.gameId}|${r.label || ''}`, r]));
    for (let i = 0; i < cellReports.length; i += 1) {
      const entry = cellReports[i];
      const row = parityByKey.get(`${entry.gameId}|${entry.label || ''}`);
      if (row && !row.pass && isObjectLike(entry.report)) {
        cellReports[i] = {
          ...entry,
          status: 'fail',
          report: {
            ...entry.report,
            pass: false,
            ok: false,
            reasons: [...(Array.isArray(entry.report.reasons) ? entry.report.reasons : []), ...row.reasons],
          },
        };
      }
    }
    var parityMarkdown = parityMod.buildParityMarkdownReport(parity);
    var parityHtml = parityMod.buildParityHtmlReport(parity);
  }

  const summary = buildMatrixSummary(cellReports);
  if (parity) summary.parity = parity;
  const html = buildMatrixHtmlReport(summary);
  const markdown = buildMatrixMarkdownReport(summary);
  fs.mkdirSync(matrixPaths.outDir, { recursive: true });
  fs.writeFileSync(matrixPaths.reportPath, stableStringify(summary) + '\n');
  fs.writeFileSync(matrixPaths.htmlPath, html);
  if (matrixPaths.markdownPath) fs.writeFileSync(matrixPaths.markdownPath, markdown);
  if (parity) {
    fs.writeFileSync(matrixPaths.parityReportPath, stableStringify(parity) + '\n');
    fs.writeFileSync(matrixPaths.parityMarkdownPath, parityMarkdown);
    fs.writeFileSync(matrixPaths.parityHtmlPath, parityHtml);
  }

  return {
    summary,
    html,
    markdown,
    parity,
    exitCode: summary.pass ? 0 : 1,
    outPaths: matrixPaths,
    cells: cellResults.map((result, i) => ({
      gameId: plan[i].gameId,
      label: plan[i].label,
      viewport: plan[i].viewport,
      result,
    })),
  };
}

/**
 * Parse matrix CLI args. Supports `--flag value` and `--flag=value`;
 * `--mask` is repeatable; `--games` / `--viewports` take comma-separated
 * lists. Unknown `--*` flags throw (exit-2 class). `--original`/`--air`
 * are refused here (single-cell compare options).
 */
export function parseMatrixArgs(argv = process.argv.slice(2)) {
  const options = { maskRegions: [] };
  const positional = [];
  let sawViewports = false;
  let sawViewportAlias = false;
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
    const consumeNumber = () => {
      const raw = consume();
      if (String(raw).trim() === '') throw new Error(`${arg} must be a finite number, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${arg} must be a finite number, got ${JSON.stringify(raw)}`);
      return n;
    };
    const consumePositiveIntNumber = (label) => {
      const raw = consume();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a positive integer, got ${JSON.stringify(raw)}`);
      return n;
    };
    const consumeNonNegativeIntNumber = (label) => {
      const raw = consume();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) throw new Error(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
      return n;
    };
    const consumeThresholdNumber = (label) => {
      const raw = consume();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
      return n;
    };
    switch (arg) {
      case '--game':
        if (options.games !== undefined) throw new Error('--game and --games are mutually exclusive; pass only one');
        options.gameId = consume(); break;
      case '--games':
        if (options.gameId !== undefined) throw new Error('--game and --games are mutually exclusive; pass only one');
        options.games = consume(); break;
      case '--viewports':
        if (sawViewportAlias) throw new Error('--viewports and --viewport are mutually exclusive; pass only one');
        sawViewports = true;
        options.viewports = consume(); break;
      case '--viewport':
        if (sawViewports) throw new Error('--viewports and --viewport are mutually exclusive; pass only one');
        sawViewportAlias = true;
        options.viewports = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--url': options.url = consume(); break;
      case '--chrome': options.chromePath = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--report': options.matrixReportPath = consume(); break;
      case '--html': options.matrixHtmlPath = consume(); break;
      case '--markdown': options.matrixMarkdownPath = consume(); break;
      case '--parity': options.parity = true; break;
      case '--parity-report': options.matrixParityReportPath = consume(); break;
      case '--parity-markdown': options.matrixParityMarkdownPath = consume(); break;
      case '--parity-html': options.matrixParityHtmlPath = consume(); break;
      case '--max-diff-pixels': (options.thresholds ??= {}).maxDiffPixels = consumeThresholdNumber('threshold maxDiffPixels'); break;
      case '--max-diff-ratio': (options.thresholds ??= {}).maxDiffRatio = consumeThresholdNumber('threshold maxDiffRatio'); break;
      case '--max-channel-diff': (options.thresholds ??= {}).maxChannelDiff = consumeThresholdNumber('threshold maxChannelDiff'); break;
      case '--max-ink-mass': (options.thresholds ??= {}).maxInkMass = consumeThresholdNumber('threshold maxInkMass'); break;
      case '--max-hotspot-tiles': (options.thresholds ??= {}).maxHotspotTiles = consumeNonNegativeIntNumber('threshold maxHotspotTiles'); break;
      case '--tolerance': {
        const rawTolerance = consume();
        if (String(rawTolerance).trim() === '') {
          throw new Error(`threshold tolerance must be a finite number in [0, 255], got ${JSON.stringify(rawTolerance)}`);
        }
        const toleranceValue = Number(rawTolerance);
        if (!Number.isFinite(toleranceValue) || toleranceValue < 0 || toleranceValue > 255) {
          throw new Error(`threshold tolerance must be a finite number in [0, 255], got ${JSON.stringify(rawTolerance)}`);
        }
        options.tolerance = toleranceValue;
        break;
      }
      case '--diff-amplify': {
        const rawAmplify = consume();
        if (String(rawAmplify).trim() === '') throw new Error(`diffAmplify must be a finite number > 0, got ${JSON.stringify(rawAmplify)}`);
        const amplifyValue = Number(rawAmplify);
        if (!Number.isFinite(amplifyValue) || amplifyValue <= 0) throw new Error(`diffAmplify must be a finite number > 0, got ${JSON.stringify(rawAmplify)}`);
        options.diffAmplify = amplifyValue;
        break;
      }
      case '--hotspot-sheet-tiles': options.hotspotSheetTiles = consumeNonNegativeIntNumber('hotspotSheetTiles'); break;
      case '--tile-size': options.tileSize = consumePositiveIntNumber('tileSize'); break;
      case '--top-regions': options.topRegions = consumeNonNegativeIntNumber('topRegions'); break;
      case '--timeout-ms': options.timeoutMs = consumePositiveIntNumber('timeoutMs'); break;
      case '--settle-ms': options.settleMs = consumeNonNegativeIntNumber('settleMs'); break;
      case '--min-frames': options.minFrames = consumePositiveIntNumber('minFrames'); break;
      case '--wait-for': options.waitForExpression = consume(); break;
      case '--label': options.label = consume(); break;
      case '--notes': options.notes = consume(); break;
      case '--mask': options.maskRegions.push(consume()); break;
      case '--pairs': options.pairs = consume(); break;
      case '--pairs-file': options.pairsFile = consume(); break;
      case '--no-air': options.noAir = true; break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = consume(); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  if (positional.length > 1) {
    throw new Error(`expected at most one positional <out-dir>, got ${positional.length}`);
  }
  if (positional.length > 0) options.positional = positional;
  if (options.maskRegions.length === 0) delete options.maskRegions;
  // The first positional is an alias for --out-dir (mirrors compare.mjs).
  // Giving both is refused rather than silently ignoring one of them.
  if (options.positional && options.positional.length > 0) {
    if (options.outDir) {
      throw new Error('positional outDir and --out-dir both given; pass only one');
    }
    options.outDir = options.positional[0];
  }
  return options;
}

export function formatMatrixHelp() {
  return [
    'Usage: node tools/air-visual-diff/matrix.mjs [options]',
    '  --games <id,id,...>      Game ids (default: brick-breaker; mutually exclusive with --game)',
    '  --game <id>              Single game id (alias for a one-game matrix; mutually exclusive with --games)',
    '  --viewports <WxH@dpr,..> Viewports, e.g. 1000x900@1,800x600@1 (default: 1000x900@1; mutually exclusive with --viewport)',
    '  --viewport <spec>        Alias for --viewports (mutually exclusive with --viewports)',
    '  --pairs <json>           Offline pairs JSON keyed by "<gameId>|<WxH@dpr>": {"brick-breaker|1000x900@1":{"original":png,"air":png}}',
    '  --pairs-file <file>      Offline pairs JSON file (same shape as --pairs)',
    '  --out-dir <dir>          Matrix output directory inside an out/ directory (default: out/air-visual-diff-matrix; reports/ and non-out paths refused)',
    '  --report <file>          Matrix report JSON path (default: <out-dir>/matrix-report.json)',
    '  --html <file>            Matrix HTML summary path (default: <out-dir>/matrix-report.html)',
    '  --markdown <file>        Matrix Markdown summary path (default: <out-dir>/matrix-report.md)',
    '  --parity                 Also gate every cell with the sample gate (visual AND sample must pass; writes parity-report.json/.md/.html). Requires AIR sample-runner reports per cell: fails closed with --no-air or offline --pairs/--pairs-file. Sample gate evaluates unmasked pixels (masks are not applied to the sample leg).',
    '  --parity-report <file>   Parity report JSON path (requires --parity; default: <out-dir>/parity-report.json)',
    '  --parity-markdown <file> Parity Markdown path (requires --parity; default: <out-dir>/parity-report.md)',
    '  --parity-html <file>     Parity HTML path (requires --parity; default: <out-dir>/parity-report.html)',
    '  --max-diff-pixels <n>    Threshold: max differing pixels per cell (default: 0 when thresholds given)',
    '  --max-diff-ratio <n>     Threshold: max diff ratio per cell (default: 0 when thresholds given)',
    '  --max-channel-diff <n>   Threshold: max channel delta per cell (default: 0 when thresholds given)',
    '  --max-ink-mass <n>       Threshold: max ink mass per cell (default: 0 when thresholds given)',
    '  --max-hotspot-tiles <n>  Threshold: max hotspot tiles per cell (default: 0 when thresholds given)',
    '  <out-dir>                Positional alias for --out-dir (refused when --out-dir is also given or multiple positionals given)',
    '  --game-dir <dir>         Explicit game site directory root for --games resolution',
    '  --games-root <dir>       Games root for --games resolution',
    '  --url <url>              Explicit original page URL (forwarded to every cell\'s original capture; AIR still uses --games)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --tolerance <n>          Per-channel tolerance in [0, 255] (default: 0)',
    '  --diff-amplify <n>       Triptych diff-panel amplification per cell (default: 4; forwarded to every cell)',
    '  --hotspot-sheet-tiles <n> Max hotspot tiles on each cell contact sheet (default: 8; forwarded to every cell)',
    '  --tile-size <px>         Hotspot tile size (default: 128)',
    '  --top-regions <n>        Number of top diff regions kept (default: 8)',
    '  --mask <x,y,w,h>         Masked region (repeatable; forwarded to every cell)',
    '  --no-air                 Capture original only per cell (capture smoke)',
    '  --timeout-ms <ms>        Capture budget per cell (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait for the original capture (default: 1500)',
    '  --min-frames <n>         AIR sample minimum frames (default: 3)',
    '  --wait-for <js-expr>     Optional JS boolean expression polled after original load',
    '  --label <text>           Label forwarded to every cell report',
    '  --notes <text>           Free-form notes forwarded to every cell report',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team/lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts for the AIR sample',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts',
    'Exit codes: 0 = every cell passed, 1 = FAIL (fail-closed, matrix report still written), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseMatrixArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatMatrixHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatMatrixHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runVisualDiffMatrix(options);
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
        identicalCells: result.summary.identicalCells,
        totalDiffPixels: result.summary.totalDiffPixels,
        maxDiffRatio: result.summary.maxDiffRatio,
        maxInkMass: result.summary.maxInkMass,
        worstCell: result.summary.worstCell,
        totalHotspotTiles: result.summary.totalHotspotTiles,
        reasons: result.summary.reasons,
        ...(result.parity ? { parityPass: result.parity.pass, parityCells: result.parity.cellCount, parityFailedCells: result.parity.failedCells, parityReportPath: result.outPaths.parityReportPath } : {}),
        reportPath: result.outPaths.reportPath,
        htmlPath: result.outPaths.htmlPath,
        markdownPath: result.outPaths.markdownPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err instanceof UsageConfigError
        || /refusing to write|refusing to overwrite|gameId must|unknown argument|missing value|must be a positive|must be a finite|duplicate|not be empty|must be|no offline pair|pairs/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
