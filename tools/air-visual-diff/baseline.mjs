/**
 * Baseline storage helpers for AIR visual-diff reports (M636).
 *
 * A baseline captures the summary numbers of an accepted `air-visual-diff/1`
 * report under a stable cell key so later runs can be compared against it
 * deterministically. This module is pure logic plus two guarded file
 * helpers: every write goes through the shared visual-diff path guard
 * (`assertVisualDiffPathAllowed`, which refuses `src/`/`tools/`/`test/`/
 * `reports/`/`docs/` and game inputs) and refuses to alias a matrix report
 * or a per-cell report target.
 *
 * Baseline file shape (`air-visual-diff-baseline/1`):
 * `{ schema, schemaVersion, entries: { "<gameId>|<WxH@dpr>": {...} } }`
 * where each entry is `{ gameId, label, viewport, diffPixels, diffRatio,
 * inkMass, maxChannelDiff, hotspotTiles, identical }`. Entries are stored
 * under canonical keys sorted by (gameId, width, height, dpr); the file is
 * written with `stableStringify` + trailing newline so re-writes of the
 * same content are byte-identical.
 *
 * No clock, no random values, no absolute host paths are recorded.
 */

import fs from 'node:fs';
import path from 'node:path';

import { assertVisualDiffPathAllowed, canonicalizePathForGuardNative } from './capture.mjs';
import { stableStringify } from './report.mjs';
import { formatViewportLabel } from './matrix.mjs';

export const BASELINE_SCHEMA = 'air-visual-diff-baseline/1';
export const BASELINE_SCHEMA_VERSION = 1;

/** Usage/config refusal for baseline helpers (CLI exit-2 class). */
export class BaselineConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BaselineConfigError';
    this.exitCode = 2;
  }
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseViewport(viewport) {
  if (!isObjectLike(viewport)) return null;
  const width = numOrNull(viewport.width);
  const height = numOrNull(viewport.height);
  const dpr = numOrNull(viewport.dpr);
  if (width === null || height === null || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  return { width, height, dpr: dpr === null ? 1 : dpr };
}

/** Canonical baseline key `"<gameId>|<WxH@dpr>"`, or `null` when unusable. */
export function baselineCellKey(gameId, viewport) {
  if (typeof gameId !== 'string' || !gameId.trim()) return null;
  const vp = parseViewport(viewport);
  if (!vp) return null;
  return `${gameId.trim()}|${formatViewportLabel(vp)}`;
}

function compareBaselineEntries(a, b) {
  if (a.gameId !== b.gameId) return a.gameId < b.gameId ? -1 : 1;
  const vpA = a.viewport || {};
  const vpB = b.viewport || {};
  if (vpA.width !== vpB.width) return (vpA.width ?? 0) - (vpB.width ?? 0);
  if (vpA.height !== vpB.height) return (vpA.height ?? 0) - (vpB.height ?? 0);
  return (vpA.dpr ?? 0) - (vpB.dpr ?? 0);
}

function baselineEntryFromReport(report) {
  const source = isObjectLike(report) ? report : null;
  const summary = source && isObjectLike(source.summary) ? source.summary : null;
  const viewport = parseViewport(source ? source.viewport : null);
  const gameId = source && typeof source.gameId === 'string' && source.gameId ? source.gameId : null;
  if (!source || !summary || !viewport || !gameId) return null;
  return {
    gameId,
    label: formatViewportLabel(viewport),
    viewport,
    diffPixels: numOrNull(summary.diffPixels),
    diffRatio: numOrNull(summary.diffRatio),
    inkMass: numOrNull(summary.inkMass),
    maxChannelDiff: numOrNull(summary.maxChannelDiff),
    hotspotTiles: typeof summary.hotspotTiles === 'number' && Number.isInteger(summary.hotspotTiles) && summary.hotspotTiles >= 0
      ? summary.hotspotTiles
      : null,
    identical: summary.identical === true,
  };
}

/**
 * Build a baseline object from `air-visual-diff/1` reports, matrix cell
 * rows, or a matrix summary. Accepts: a single report, an array of
 * reports/cells, a matrix summary (`{ cells: [...] }`), or cell objects
 * `{ gameId, viewport, report }`. Reports without a usable summary or
 * viewport are skipped; later entries overwrite earlier canonical keys.
 * The result is deterministic regardless of input order for distinct keys.
 */
export function buildBaseline(inputs = []) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const flat = [];
  for (const item of list) {
    if (isObjectLike(item) && Array.isArray(item.cells)) {
      for (const cell of item.cells) flat.push(cell);
    } else {
      flat.push(item);
    }
  }
  const entries = new Map();
  for (const item of flat) {
    const report = isObjectLike(item) && isObjectLike(item.report) ? item.report : item;
    let entry = baselineEntryFromReport(report);
    if (!entry) {
      // Matrix summary cells carry only aggregated numbers (no nested
      // report); synthesize an entry from the row itself when usable.
      if (isObjectLike(item) && typeof item.gameId === 'string' && item.gameId && isObjectLike(item.viewport)) {
        const viewport = parseViewport(item.viewport);
        if (viewport) {
          entry = {
            gameId: item.gameId,
            label: formatViewportLabel(viewport),
            viewport,
            diffPixels: numOrNull(item.diffPixels),
            diffRatio: numOrNull(item.diffRatio),
            inkMass: numOrNull(item.inkMass),
            maxChannelDiff: numOrNull(item.maxChannelDiff),
            hotspotTiles: typeof item.hotspotTiles === 'number' && Number.isInteger(item.hotspotTiles) && item.hotspotTiles >= 0 ? item.hotspotTiles : null,
            identical: item.identical === true,
          };
        }
      }
    }
    if (!entry) continue;
    const key = baselineCellKey(entry.gameId, entry.viewport);
    if (key) entries.set(key, entry);
  }
  const sorted = [...entries.entries()].sort((a, b) => compareBaselineEntries(a[1], b[1]));
  const out = {};
  for (const [key, entry] of sorted) out[key] = entry;
  return { schema: BASELINE_SCHEMA, schemaVersion: BASELINE_SCHEMA_VERSION, entries: out };
}

/** Render a baseline object as deterministic JSON bytes (stable keys). */
export function serializeBaseline(baseline) {
  const normalized = isObjectLike(baseline) && isObjectLike(baseline.entries) ? baseline : buildBaseline([]);
  const keys = Object.keys(normalized.entries).sort();
  const entries = {};
  for (const key of keys) entries[key] = normalized.entries[key];
  return stableStringify({ schema: BASELINE_SCHEMA, schemaVersion: BASELINE_SCHEMA_VERSION, entries }) + '\n';
}

/** Parse baseline JSON text; malformed shapes fail closed. */
export function parseBaseline(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw new BaselineConfigError(`baseline JSON parse failed: ${err && err.message ? err.message : String(err)}`);
  }
  if (!isObjectLike(parsed) || Array.isArray(parsed) || !isObjectLike(parsed.entries)) {
    throw new BaselineConfigError('baseline must be an object with an "entries" map');
  }
  if (parsed.schema !== undefined && parsed.schema !== BASELINE_SCHEMA) {
    throw new BaselineConfigError(`unsupported baseline schema: ${String(parsed.schema)}`);
  }
  const entries = {};
  for (const key of Object.keys(parsed.entries).sort()) {
    const entry = parsed.entries[key];
    if (!isObjectLike(entry)) throw new BaselineConfigError(`baseline entry ${JSON.stringify(key)} must be an object`);
    for (const field of ['diffPixels', 'hotspotTiles']) {
      const value = entry[field];
      if (value !== undefined && value !== null && !(Number.isInteger(value) && value >= 0)) {
        throw new BaselineConfigError(`baseline entry ${JSON.stringify(key)} ${field} must be a non-negative integer or null, got ${JSON.stringify(value)}`);
      }
    }
    for (const field of ['diffRatio', 'inkMass', 'maxChannelDiff']) {
      const value = entry[field];
      if (value !== undefined && value !== null && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
        throw new BaselineConfigError(`baseline entry ${JSON.stringify(key)} ${field} must be a finite number >= 0 or null, got ${JSON.stringify(value)}`);
      }
    }
    entries[key] = entry;
  }
  return { schema: BASELINE_SCHEMA, schemaVersion: BASELINE_SCHEMA_VERSION, entries };
}

function guardBaselinePath(targetPath, options = {}) {
  assertVisualDiffPathAllowed(targetPath, options);
  const key = canonicalizePathForGuardNative(targetPath).toLowerCase();
  const aliases = [];
  if (options.matrixReportPath) aliases.push(['matrix report', options.matrixReportPath]);
  if (options.reportPath) aliases.push(['per-cell report', options.reportPath]);
  for (const [label, alias] of aliases) {
    if (canonicalizePathForGuardNative(path.resolve(String(alias))).toLowerCase() === key) {
      throw new BaselineConfigError(`refusing to write baseline over ${label}: ${path.resolve(String(targetPath))} aliases ${label} ${path.resolve(String(alias))}`);
    }
  }
}

/** Write a baseline object to `targetPath` behind the shared path guard. */
export function writeBaseline(targetPath, baseline, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new BaselineConfigError('baseline target path must be a non-empty string');
  }
  const resolved = path.resolve(targetPath);
  guardBaselinePath(resolved, options);
  const text = serializeBaseline(baseline);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, text);
  return { path: resolved, entryCount: Object.keys(parseBaseline(text).entries).length };
}

/** Read and parse a baseline file; unreadable/malformed input fails closed. */
export function readBaseline(targetPath) {
  let text;
  try {
    text = fs.readFileSync(targetPath, 'utf8');
  } catch (err) {
    throw new BaselineConfigError(`baseline unreadable: ${err && err.message ? err.message : String(err)}`);
  }
  return parseBaseline(text);
}

/**
 * Compare a report (or matrix summary/cells) against a baseline.
 * Returns `{ pass, reasons, cells }` with one row per inspected cell:
 * `missing` when the baseline has no entry, `match` when every recorded
 * number agrees, `drift` otherwise (with per-field reasons). A cell whose
 * report has no usable summary fails closed as `drift`.
 */
export function compareToBaseline(current, baseline) {
  const base = isObjectLike(baseline) && isObjectLike(baseline.entries) ? baseline : buildBaseline([]);
  const built = buildBaseline(current);
  const cells = [];
  const reasons = [];
  const keys = Object.keys(built.entries).sort();
  for (const key of keys) {
    const entry = built.entries[key];
    const expected = base.entries[key];
    if (!expected) {
      cells.push({ key, gameId: entry.gameId, label: entry.label, status: 'missing', reasons: [`no baseline entry for ${key}`] });
      reasons.push(`missing baseline entry for ${key} (fail-closed)`);
      continue;
    }
    const cellReasons = [];
    for (const field of ['diffPixels', 'diffRatio', 'inkMass', 'maxChannelDiff', 'hotspotTiles']) {
      const want = numOrNull(expected[field]);
      const got = numOrNull(entry[field]);
      // M27: both-null is missing evidence, not a match. A baseline cell
      // recorded without a measured number (or a current report that
      // produced none) must drift, never agree vacuously.
      if (want === null || got === null) {
        cellReasons.push(`${key} ${field} baseline ${want ?? 'n/a'} != current ${got ?? 'n/a'} (missing evidence, fail-closed)`);
      } else if (want !== got) {
        cellReasons.push(`${key} ${field} baseline ${want} != current ${got}`);
      }
    }
    if ((expected.identical === true) !== (entry.identical === true)) {
      cellReasons.push(`${key} identical baseline ${expected.identical === true} != current ${entry.identical === true}`);
    }
    cells.push({
      key,
      gameId: entry.gameId,
      label: entry.label,
      status: cellReasons.length === 0 ? 'match' : 'drift',
      reasons: cellReasons,
    });
    reasons.push(...cellReasons);
  }
  // Cells present in the baseline but absent from current input: an empty
  // current set inspects nothing and stays failing (`cells.length > 0` is
  // false). When the caller did inspect a non-empty current set, any baseline
  // entry omitted from current is missing coverage and fails closed (M48),
  // so a caller cannot pass a baseline gate by dropping the failing cells.
  const baseKeys = Object.keys(base.entries || {});
  if (cells.length > 0 && baseKeys.length > 0) {
    for (const key of baseKeys.sort()) {
      if (!Object.prototype.hasOwnProperty.call(built.entries, key)) {
        const reason = `baseline cell ${key} missing from current results (coverage dropped, fail-closed)`;
        cells.push({ key, status: 'missing', reasons: [reason] });
        reasons.push(reason);
      }
    }
  }
  return { pass: cells.length > 0 && reasons.length === 0, reasons, cells };
}
