/**
 * AIR sample gate (M575): one fail-closed verdict combining the AIR sample
 * runner report (`air-sample-runner/1`) with an optional original-vs-AIR
 * visual diff, under thresholds from the air-gate pixel gate.
 *
 * Two layers:
 *
 *   - `evaluateSampleGate(input, options)` — pure, deterministic, never
 *     throws. It folds every piece of supplied evidence into a single
 *     `air-sample-gate/1` report. No clocks, no randomness, no host paths:
 *     identical inputs always produce a byte-identical report (the tests pin
 *     this via `stableStringify`).
 *   - `runSampleGate(options, deps)` — orchestration + CLI. Capture mode
 *     (default) captures the original page screenshot and runs the AIR
 *     sample via the importable helpers of `tools/air-visual-diff`
 *     (`captureOriginalScreenshot` / `captureAirSampleScreenshot`,
 *     themselves delegating to `tools/air-sample-runner/run-sample.mjs`);
 *     offline mode diffs existing `--original` / `--air` PNGs against an
 *     existing `--sample-report` JSON. Neither upstream tool is edited —
 *     imported only. `deps.captureOriginalFn` / `deps.captureAirFn` /
 *     `deps.runSampleFn` are injectable so tests run hermetically with fake
 *     drivers and never launch Chrome.
 *
 * Gates (canonical order, `SAMPLE_GATE_CHECK_IDS`):
 *   - `sample`      runner report present, schema `air-sample-runner/1`,
 *                   `pass === true`, `ok === true` (missing/false fails
 *                   closed), `failedChecks`/`reasons` empty, exit code 0, and
 *                   gameId consistent between an explicit input gameId and
 *                   the report (an omitted input gameId leaves `report.gameId`
 *                   authoritative). M1412/M1512 strict hard gate: scripted-steps
 *                   evidence must not fail — `report.stepsPass !== false`
 *                   (boolean or null only; when `steps.count > 0` it must be
 *                   `true`), `report.steps.pass !== false`,
 *                   `report.steps.timedOut !== true`, `report.stepsTimedOut !==
 *                   true` (top-level mirror, boolean only), no
 *                   `report.steps.list[]` entry with `ok !== true`, and every
 *                   `report.checkpoints[]` entry must carry live metrics
 *                   (`metrics.present === true`). A step-bearing report
 *                   (steps count/list non-empty) without `stepsPass === true`
 *                   fails; legacy/synthetic reports with no steps evidence are
 *                   not failed solely for missing `stepsPass`. The
 *                   optional `report.pixel` block (M1412 golden pixel gate)
 *                   must be well-formed with `pixel.pass === true`, no
 *                   missing/failed checkpoint entries and (when present)
 *                   `pixel.final.pass === true`; when the caller supplies
 *                   golden paths (`checkpointGoldens` / `goldenPath` /
 *                   `pixelTol`, CLI `--checkpoint-golden` / `--golden` /
 *                   `--pixel-tol`) `report.pixel.pass === true` is REQUIRED
 *                   (missing pixel block fails closed), every requested
 *                   checkpoint name must appear passing in
 *                   `report.pixel.checkpoints`, `pixel.final` must pass when a
 *                   final golden is requested, and the tolerance must agree
 *                   (default 24). When the caller omits `sampleExitCode`,
 *                   it is inferred from `report.pass` exactly the way the
 *                   runner derives its own exit code (`pass ? 0 : 1`) and
 *                   flagged via `exitCodeInferred: true`; `runSampleGate`
 *                   always passes the real runner exit code.
 *   - `zero-dom`    `zeroDom.pass === true` (report value, optionally
 *                   overridden by `input.zeroDomPass`; a conflicting override
 *                   fails closed, never masks the report, and an override
 *                   can never substitute for a missing report block/pass).
 *   - `console`     console-error and page-error counts are measured
 *                   integers equal to 0 from the report's `console` block;
 *                   conflicting scalar overrides fail and overrides never
 *                   substitute for missing report fields.
 *   - `runtime`     post-boot runtime-error and webhost-error counts are 0
 *                   from the report's `runtimeErrors` block, the diagnostics
 *                   mirror agrees with `runtimeErrors`, and the listed error
 *                   rows never exceed the reported count; missing blocks fail
 *                   closed regardless of overrides.
 *   - `diagnostics` boot diagnostics present with `errorCount === 0` and
 *                   `scripts.failed === 0` (missing/`null` fails closed).
 *   - `screenshot`  original and AIR screenshots are present with matching
 *                   byte lengths and SHA-256 digests. M1412/M1512 strict hard
 *                   gate: the runner report's `screenshot.errors` must be
 *                   empty/absent (a non-array or non-empty errors list fails
 *                   closed, so a canvas-fallback rescue or settle/CDP timeout
 *                   never passes), the capture must not have come from the
 *                   canvas-toDataURL fallback (`screenshot.fallback !== true`
 *                   and `screenshot.via !== 'canvas-toDataURL'`; non-boolean
 *                   `fallback` fails closed) and `screenshot.settleStable !==
 *                   false`.
 *                   Evidence resolves from
 *                   in-memory bytes first, then caller summaries
 *                   (`originalScreenshot` / `airScreenshot`), then the runner
 *                   report's `screenshot` block (AIR side). When bytes are
 *                   supplied, any summary passed alongside them is verified
 *                   against the bytes (`present !== false`, `byteLength`
 *                   when given, `sha256` when given) and a conflict fails
 *                   closed. Summary-only evidence with `present: true`
 *                   requires a valid 64-hex `sha256`. When AIR bytes are
 *                   supplied they must match the runner report's
 *                   `screenshot.byteLength`/`sha256` (stale/truncated/conflict
 *                   fail-closed) and `screenshot.present` must be `true`.
 *   - `visual`      optional pixel gate. Trust boundary: when both
 *                   `originalBytes` and `airBytes` are supplied the pixel diff
 *                   is ALWAYS computed from those bytes with
 *                   `computeVisualDiff` and drives the verdict; a
 *                   `visualDiff` passed alongside bytes is only cross-checked
 *                   (width/height/total/counted/masked pixels, diffPixels,
 *                   diffRatio, maxChannelDiff, meanAbsDiff, inkMass,
 *                   tolerance and hotspot-tile count) and any mismatch fails
 *                   closed. Standalone `visualDiff` is trusted as the diff
 *                   source only when no screenshot bytes were supplied at
 *                   all (nothing to compare it against); supplied but
 *                   empty/invalid bytes fail closed instead of falling back
 *                   to it. Both paths run `evaluatePixelGate`
 *                   stats plus a tile-hotspot budget; outside thresholds and
 *                   `requireVisual` the check is `skipped` (pass) without
 *                   evidence. `visualDiff.tiles` must be an array of plain
 *                   objects with non-negative integer `diffPixels` whose sum
 *                   equals `diffPixels`; `grid` (when present) must be
 *                   positive integers with `tiles.length === columns*rows`;
 *                   `maskedPixels` must be an integer >= 0 with
 *                   `countedPixels + maskedPixels === totalPixels` and
 *                   `width*height === totalPixels`; `diffPixels > 0` requires a
 *                   non-empty `topRegions` array when `topRegions > 0`; and
 *                   `tolerance` (when present) must equal the effective
 *                   threshold tolerance. Threshold Problems (unknown keys,
 *                   negative/NaN values, bad tolerance/tile size) always fail
 *                   this check closed.
 *
 * Thresholds (`DEFAULT_SAMPLE_GATE_THRESHOLDS`, strict-by-default):
 *   `maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0,
 *   maxHotspotTiles: 0, tolerance: 0`. Overrides merge (later wins) from
 *   `input.pixelThresholds`, `input.thresholds`, top-level input keys,
 *   then the same slots on `options`, then scalar `tolerance`. `tileSize`
 *   (default 128) and `topRegions` (default 8) are separate options. The
 *   resolved thresholds are echoed in the report JSON-sanitized: any value
 *   that is not a finite number (BigInt, NaN/Infinity, object/circular, ...)
 *   is echoed as `null` while still failing the check closed, so the report
 *   always serializes. `grid`, `diffBoundingBox` and `topRegions` copies are
 *   likewise whitelisted to finite numbers/null.
 *
 * Fail-closed posture: missing, mistyped, conflicting or inconsistent
 * evidence fails the corresponding check; `evaluateSampleGate` never throws
 * (an internal error still yields a structured all-fail report). Hotspot
 * accounting is a single O(tiles) pass and a provided `visualDiff` is never
 * re-sorted — only its first 8 top regions are sanitized into the report —
 * so evaluation stays linear in the evidence size.
 *
 * Offline mode (`--original` + `--air` + `--sample-report`): when `--game` /
 * `gameId` is omitted the sample report's own gameId governs evaluation (the
 * `brick-breaker` default is only used for the default output directory
 * name), so offline runs on any game work without a redundant `--game`.
 * Path options (`originalPath`, `airPath`, `sampleReportPath`,
 * `airRunnerReportPath`, `outDir`, `reportPath`, `originalOutPath`,
 * `airOutPath`) must be undefined/null or non-blank strings; anything else
 * is a `UsageConfigError` (exit 2). One validated offline predicate drives
 * both `runSampleGate` and `assertSampleGatePathsAllowed`.
 *
 * Outputs (always under an `out/` directory; `reports/`, non-`out/` paths
 * and protected inputs are refused via the visual-diff guard before any
 * capture starts; colliding targets — canonical path, case variant, or
 * two existing files sharing one inode via hardlink — and input aliasing are
 * refused too):
 *   `<outDir>/report.json` (schema `air-sample-gate/1`), plus in capture
 *   mode `<outDir>/original.png` and `<outDir>/air.png`. The sample runner
 *   keeps writing its own report/screenshot under `out/air-sample-runner/`
 *   (or `--air-runner-report` / `--air-out`).
 *
 * Exit codes: 0 = gate passed, 1 = gate FAIL (report still written; thrown
 * capture/evaluate errors become fail-closed reasons), 2 = usage/config
 * refusal (unknown args, invalid numerics/path option types, refused or
 * colliding/hardlinked output path, incomplete offline trio, unreadable
 * offline inputs, upstream path-guard refusal during capture setup; nothing
 * written).
 *
 * Pure Node 20 built-ins only; no third-party dependencies.
 *
 * Verification boundary: capture-mode orchestration is exercised here with
 * injected capture drivers (no Chrome is launched by tests); a real-Chrome
 * end-to-end capture run remains a separate integration step. Hardlink
 * collision tests skip themselves on filesystems without hardlink support.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { crc32, evaluatePixelGate } from './png-diff.mjs';
import { computeVisualDiff } from '../air-visual-diff/diff.mjs';
import {
  captureOriginalScreenshot,
  captureAirSampleScreenshot,
  assertVisualDiffPathAllowed,
  canonicalizePathForGuardNative,
  DEFAULT_VIEWPORT,
} from '../air-visual-diff/capture.mjs';
import {
  evaluateOriginalCapture,
  evaluateAirCapture,
} from '../air-visual-diff/compare.mjs';
import { stableStringify } from '../air-visual-diff/report.mjs';
import {
  SAMPLE_REPORT_SCHEMA,
  DEFAULT_PIXEL_TOLERANCE,
  evaluateSamplePixelGate,
  normalizeCheckpointGoldens,
  parseCheckpointGoldenArg,
  parsePixelTolArg,
} from '../air-sample-runner/run-sample.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SAMPLE_GATE_SCHEMA = 'air-sample-gate/1';
export const SAMPLE_GATE_SCHEMA_VERSION = 1;
export const SAMPLE_GATE_CHECK_IDS = Object.freeze([
  'sample',
  'zero-dom',
  'console',
  'runtime',
  'diagnostics',
  'screenshot',
  'visual',
]);
export const DEFAULT_SAMPLE_GATE_THRESHOLDS = Object.freeze({
  maxDiffPixels: 0,
  maxDiffRatio: 0,
  maxChannelDiff: 0,
  maxInkMass: 0,
  maxHotspotTiles: 0,
  tolerance: 0,
});
export const DEFAULT_SAMPLE_GATE_TILE_SIZE = 128;
export const DEFAULT_SAMPLE_GATE_TOP_REGIONS = 8;

const THRESHOLD_KEYS = Object.freeze(Object.keys(DEFAULT_SAMPLE_GATE_THRESHOLDS));
const PIXEL_THRESHOLD_KEYS = Object.freeze(['maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_SANITIZED_TOP_REGIONS = 8;

/** Usage/config refusal (CLI exit 2, nothing written). */
export class UsageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageConfigError';
    this.exitCode = 2;
  }
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function isPlainObjectLike(v) {
  return isObjectLike(v) && !Array.isArray(v);
}

function own(obj, key) {
  return isObjectLike(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}...` : value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function errorMessage(err) {
  try {
    if (err && typeof err.message === 'string' && err.message.length > 0) return err.message.slice(0, 500);
    return String(err).slice(0, 500);
  } catch {
    return 'unknown error';
  }
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * Read `{ width, height }` from PNG bytes by validating the signature and
 * the IHDR chunk (length, type and CRC) only — no pixel decode. Throws on
 * anything malformed; callers convert that into a fail-closed reason.
 */
export function readPngDimensions(input) {
  const bytes = toByteArray(input);
  if (!bytes) throw new TypeError('PNG dimensions require PNG bytes (Uint8Array / ArrayBuffer)');
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.byteLength < 8 + 8 + 13 + 4) {
    throw new RangeError(`truncated PNG: ${bytes.byteLength} bytes`);
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== signature[i]) throw new RangeError('bad PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(8, false);
  const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (type !== 'IHDR' || length !== 13) throw new RangeError(`first chunk must be a 13-byte IHDR, got ${type} (${length})`);
  const storedCrc = view.getUint32(8 + 8 + 13, false);
  if (crc32(bytes.subarray(12, 12 + 4 + 13)) !== storedCrc) throw new RangeError('IHDR CRC mismatch');
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`invalid PNG dimensions ${width}x${height}`);
  }
  return { width, height };
}

function pickTopLevelThresholds(obj) {
  const out = {};
  if (!isObjectLike(obj)) return out;
  for (const key of THRESHOLD_KEYS) {
    if (own(obj, key) && obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

/**
 * Merge threshold sources (later wins) and validate. Sources in order:
 * `input.pixelThresholds`, `input.thresholds`, top-level input keys,
 * `options.pixelThresholds`, `options.thresholds`, top-level option keys;
 * scalar `tolerance` on input/options is applied last. Returns the resolved
 * thresholds plus a `problems` list that fails the visual check closed.
 *
 * The echoed `thresholds` are JSON-sanitized: any value that is not a finite
 * number (BigInt, NaN/Infinity, object/circular, string, ...) is echoed as
 * `null` so the report always serializes; invalid values still fail the
 * visual check closed through `problems`.
 */
export function resolveSampleGateThresholds(input = {}, options = {}) {
  const src = isPlainObjectLike(input) ? input : {};
  const opts = isPlainObjectLike(options) ? options : {};
  const problems = [];
  const merged = { ...DEFAULT_SAMPLE_GATE_THRESHOLDS };
  const sources = [
    src.pixelThresholds,
    src.thresholds,
    pickTopLevelThresholds(src),
    opts.pixelThresholds,
    opts.thresholds,
    pickTopLevelThresholds(opts),
  ];
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    if (!isPlainObjectLike(source)) {
      problems.push(`thresholds must be a plain object, got ${describeValue(source)}`);
      continue;
    }
    for (const key of Object.keys(source)) {
      if (!THRESHOLD_KEYS.includes(key)) {
        problems.push(`unknown threshold key: ${key}`);
        continue;
      }
      if (source[key] !== undefined) merged[key] = source[key];
    }
  }
  if (src.tolerance !== undefined) merged.tolerance = src.tolerance;
  if (opts.tolerance !== undefined) merged.tolerance = opts.tolerance;

  for (const key of PIXEL_THRESHOLD_KEYS) {
    const value = merged[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      problems.push(`threshold ${key} must be a finite number >= 0, got ${describeValue(value)}`);
    }
  }
  if (!Number.isInteger(merged.maxHotspotTiles) || merged.maxHotspotTiles < 0) {
    problems.push(`threshold maxHotspotTiles must be an integer >= 0, got ${describeValue(merged.maxHotspotTiles)}`);
  }
  const tolerance = merged.tolerance;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    problems.push(`threshold tolerance must be a finite number in [0, 255], got ${describeValue(tolerance)}`);
  }
  const thresholds = {};
  for (const key of THRESHOLD_KEYS) {
    const value = merged[key];
    thresholds[key] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return { thresholds, problems };
}

/**
 * Resolve a count that must be a measured integer >= 0 from the sample
 * report. The report value is required regardless of any caller override; an
 * override (not `undefined`) must itself be an integer >= 0 and agree with the
 * report value when present — a conflict fails closed instead of masking the
 * report, and an override can never substitute for a missing report field.
 */
function resolveCount(label, reportValue, overrideValue) {
  const problems = [];
  let value = null;
  let reportUsable = false;
  if (reportValue === undefined || reportValue === null) {
    problems.push(`${label} missing from sample report (fail-closed)`);
  } else if (typeof reportValue !== 'number' || !Number.isInteger(reportValue) || reportValue < 0) {
    problems.push(`${label} in sample report must be an integer >= 0, got ${describeValue(reportValue)}`);
  } else {
    reportUsable = true;
    value = reportValue;
  }
  if (overrideValue !== undefined) {
    if (typeof overrideValue !== 'number' || !Number.isInteger(overrideValue) || overrideValue < 0) {
      problems.push(`${label} override must be an integer >= 0, got ${describeValue(overrideValue)}`);
      value = null;
    } else if (!reportUsable) {
      problems.push(`${label} override cannot substitute for a missing sample report value (fail-closed)`);
      value = null;
    } else if (overrideValue !== reportValue) {
      problems.push(`${label} override ${describeValue(overrideValue)} conflicts with sample report value ${describeValue(reportValue)} (fail-closed)`);
      value = null;
    }
  }
  return { value, problems };
}

function emptyScreenshotEvidence(source) {
  return { present: false, byteLength: 0, sha256: null, source: source ?? null };
}

function parseSummarySha256(label, raw, problems) {
  if (raw === undefined || raw === null) return { sha256: null, invalid: false };
  if (typeof raw === 'string' && SHA256_HEX_RE.test(raw)) return { sha256: raw.toLowerCase(), invalid: false };
  problems.push(`${label} screenshot sha256 must be 64 hex characters, got ${describeValue(raw)}`);
  return { sha256: null, invalid: true };
}

/**
 * Resolve one screenshot's `{ present, byteLength, sha256, source }`
 * evidence from bytes, a caller summary, or a runner-report summary.
 * Appends fail-closed problems for malformed/inconsistent evidence.
 *
 * When bytes are supplied, a summary passed alongside them is verified
 * against the bytes (`present !== false`, `byteLength`, `sha256` when present)
 * and any conflict fails closed; bytes stay the evidence source. Summary-only
 * evidence with `present: true` requires a valid 64-hex `sha256` per contract.
 */
function resolveScreenshotEvidence({ label, bytesInput, summary, problems }) {
  const summaryGiven = summary !== undefined && summary !== null;
  let summaryObject = null;
  if (summaryGiven) {
    if (isPlainObjectLike(summary)) {
      summaryObject = summary;
    } else {
      problems.push(`${label} screenshot summary must be a plain object, got ${describeValue(summary)}`);
    }
  }
  if (bytesInput !== undefined && bytesInput !== null) {
    const bytes = toByteArray(bytesInput);
    if (!bytes) {
      problems.push(`${label} screenshot bytes must be Uint8Array/ArrayBuffer, got ${describeValue(bytesInput)}`);
      return emptyScreenshotEvidence('bytes');
    }
    if (bytes.byteLength === 0) {
      problems.push(`${label} screenshot bytes are empty (fail-closed)`);
      return emptyScreenshotEvidence('bytes');
    }
    const byteLength = bytes.byteLength;
    const digest = sha256Hex(bytes);
    if (summaryObject) {
      if (summaryObject.present === false) {
        problems.push(`${label} screenshot summary present=false conflicts with supplied bytes (fail-closed)`);
      } else if (summaryObject.present !== undefined && summaryObject.present !== true) {
        problems.push(`${label} screenshot summary present must be a boolean, got ${describeValue(summaryObject.present)}`);
      }
      if (summaryObject.byteLength !== undefined && summaryObject.byteLength !== null
        && summaryObject.byteLength !== byteLength) {
        problems.push(`${label} screenshot summary byteLength ${describeValue(summaryObject.byteLength)} conflicts with supplied bytes ${byteLength} (fail-closed)`);
      }
      if (summaryObject.sha256 !== undefined && summaryObject.sha256 !== null) {
        if (typeof summaryObject.sha256 === 'string' && SHA256_HEX_RE.test(summaryObject.sha256)) {
          if (summaryObject.sha256.toLowerCase() !== digest) {
            problems.push(`${label} screenshot summary sha256 ${summaryObject.sha256} conflicts with supplied bytes ${digest} (fail-closed)`);
          }
        } else {
          problems.push(`${label} screenshot sha256 must be 64 hex characters, got ${describeValue(summaryObject.sha256)}`);
        }
      }
    }
    return { present: true, byteLength, sha256: digest, source: 'bytes' };
  }
  if (summaryObject) {
    const { sha256, invalid: shaInvalid } = parseSummarySha256(label, summaryObject.sha256, problems);
    const present = summaryObject.present;
    const byteLength = summaryObject.byteLength;
    if (present === true) {
      if (!Number.isInteger(byteLength) || byteLength <= 0) {
        problems.push(`${label} screenshot byteLength must be a positive integer when present, got ${describeValue(byteLength)}`);
        return { present: false, byteLength: 0, sha256, source: 'summary' };
      }
      if (sha256 === null) {
        if (!shaInvalid) problems.push(`${label} screenshot summary-only evidence requires sha256 (fail-closed)`);
        return { present: false, byteLength: 0, sha256: null, source: 'summary' };
      }
      return { present: true, byteLength, sha256, source: 'summary' };
    }
    if (present === false) {
      if (typeof byteLength === 'number' && byteLength > 0) {
        problems.push(`${label} screenshot summary is inconsistent: present=false with byteLength ${byteLength}`);
      }
      return { present: false, byteLength: 0, sha256, source: 'summary' };
    }
    problems.push(`${label} screenshot summary present must be a boolean, got ${describeValue(present)}`);
    return emptyScreenshotEvidence('summary');
  }
  if (!summaryGiven) problems.push(`${label} screenshot evidence missing (fail-closed)`);
  return emptyScreenshotEvidence(summaryGiven ? 'summary' : null);
}

function sanitizeTopRegion(tile) {
  const t = isPlainObjectLike(tile) ? tile : {};
  const num = (key) => numOrNull(t[key]);
  return {
    index: num('index'),
    column: num('column'),
    row: num('row'),
    x: num('x'),
    y: num('y'),
    width: num('width'),
    height: num('height'),
    diffPixels: num('diffPixels'),
    diffRatio: num('diffRatio'),
    maxChannelDiff: num('maxChannelDiff'),
    inkMass: num('inkMass'),
  };
}

function sanitizeBoundingBox(value) {
  if (!isPlainObjectLike(value)) return null;
  return {
    x: numOrNull(value.x),
    y: numOrNull(value.y),
    width: numOrNull(value.width),
    height: numOrNull(value.height),
    minX: numOrNull(value.minX),
    minY: numOrNull(value.minY),
    maxX: numOrNull(value.maxX),
    maxY: numOrNull(value.maxY),
  };
}

function sanitizeGrid(value) {
  if (!isPlainObjectLike(value)) return null;
  return {
    columns: numOrNull(value.columns),
    rows: numOrNull(value.rows),
    tileSize: numOrNull(value.tileSize),
  };
}

/**
 * Validate one visual diff object (computed or standalone provided) and
 * derive its lens stats, pixel-gate verdict and tile-hotspot summary.
 * Single linear pass over tiles; never throws.
 */
function evaluateVisualDiffObject(diff, ctx) {
  const { thresholds, tileSizeRaw, topRegionsRaw, configOk, includePixelGate } = ctx;
  const reasons = [];
  const width = numOrNull(diff.width);
  const height = numOrNull(diff.height);
  const totalPixelsRaw = numOrNull(diff.totalPixels);
  const maskedPixels = diff.maskedPixels === undefined || diff.maskedPixels === null
    ? 0
    : numOrNull(diff.maskedPixels);
  const countedPixels = numOrNull(diff.countedPixels);
  const diffPixels = numOrNull(diff.diffPixels);
  const diffRatio = numOrNull(diff.diffRatio);
  const maxChannelDiff = numOrNull(diff.maxChannelDiff);
  const meanAbsDiff = numOrNull(diff.meanAbsDiff);
  const inkMass = numOrNull(diff.inkMass);
  const numericFields = [
    ['width', width], ['height', height], ['totalPixels', totalPixelsRaw],
    ['maskedPixels', maskedPixels], ['countedPixels', countedPixels],
    ['diffPixels', diffPixels], ['diffRatio', diffRatio],
    ['maxChannelDiff', maxChannelDiff], ['meanAbsDiff', meanAbsDiff], ['inkMass', inkMass],
  ];
  let statsUsable = true;
  for (const [key, value] of numericFields) {
    if (value === null || value < 0) {
      reasons.push(`visualDiff.${key} must be a finite number >= 0, got ${describeValue(diff[key])}`);
      statsUsable = false;
    }
  }
  if (statsUsable && (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0
    || !Number.isInteger(totalPixelsRaw) || totalPixelsRaw <= 0
    || !Number.isInteger(maskedPixels) || maskedPixels < 0
    || !Number.isInteger(countedPixels) || countedPixels < 0
    || !Number.isInteger(diffPixels) || diffPixels < 0)) {
    reasons.push('visualDiff width/height/totalPixels/counting fields must be integers (fail-closed)');
    statsUsable = false;
  }
  if (statsUsable) {
    if (width * height !== totalPixelsRaw) {
      reasons.push(`visualDiff totalPixels ${totalPixelsRaw} does not match width*height ${width * height} (fail-closed)`);
      statsUsable = false;
    } else if (countedPixels + maskedPixels !== totalPixelsRaw) {
      reasons.push(`visualDiff countedPixels ${countedPixels} + maskedPixels ${maskedPixels} does not equal totalPixels ${totalPixelsRaw} (fail-closed)`);
      statsUsable = false;
    }
  }
  if (diff.tolerance !== undefined && diff.tolerance !== null) {
    const diffTolerance = numOrNull(diff.tolerance);
    if (diffTolerance === null) {
      reasons.push(`visualDiff.tolerance must be a finite number, got ${describeValue(diff.tolerance)}`);
    } else if (typeof thresholds.tolerance === 'number' && Number.isFinite(thresholds.tolerance)
      && diffTolerance !== thresholds.tolerance) {
      reasons.push(`visualDiff.tolerance ${diffTolerance} disagrees with effective threshold tolerance ${thresholds.tolerance} (fail-closed)`);
    }
  }
  const tilesArray = Array.isArray(diff.tiles) ? diff.tiles : null;
  if (diff.tiles !== undefined && diff.tiles !== null && !tilesArray) {
    reasons.push(`visualDiff.tiles must be an array, got ${describeValue(diff.tiles)}`);
  }
  if (!tilesArray) {
    reasons.push('visualDiff.tiles missing or not an array (fail-closed)');
  }
  const gridInput = diff.grid;
  if (gridInput !== undefined && gridInput !== null) {
    if (!isPlainObjectLike(gridInput)) {
      reasons.push(`visualDiff.grid must be a plain object, got ${describeValue(gridInput)}`);
    } else {
      const gCols = numOrNull(gridInput.columns);
      const gRows = numOrNull(gridInput.rows);
      const gTile = numOrNull(gridInput.tileSize);
      if (!Number.isInteger(gCols) || gCols <= 0 || !Number.isInteger(gRows) || gRows <= 0
        || !Number.isInteger(gTile) || gTile <= 0) {
        reasons.push('visualDiff.grid columns/rows/tileSize must be positive integers (fail-closed)');
      } else if (tilesArray && tilesArray.length !== gCols * gRows) {
        reasons.push(`visualDiff.tiles length ${tilesArray.length} does not match grid ${gCols}x${gRows} (fail-closed)`);
      }
    }
  }
  let hotspotTiles = 0;
  let tileDiffSum = 0;
  let tilesUsable = Boolean(tilesArray);
  if (tilesArray) {
    for (let i = 0; i < tilesArray.length; i++) {
      const tile = tilesArray[i];
      if (!isPlainObjectLike(tile)) {
        reasons.push(`visualDiff.tiles[${i}] must be a plain object (fail-closed)`);
        tilesUsable = false;
        continue;
      }
      const td = tile.diffPixels;
      if (typeof td !== 'number' || !Number.isInteger(td) || td < 0) {
        reasons.push(`visualDiff.tiles[${i}].diffPixels must be a non-negative integer, got ${describeValue(td)}`);
        tilesUsable = false;
        continue;
      }
      tileDiffSum += td;
      if (td > 0) hotspotTiles += 1;
    }
  }
  if (tilesUsable && statsUsable && tileDiffSum !== diffPixels) {
    reasons.push(`visualDiff.tiles diffPixels sum ${tileDiffSum} disagrees with diffPixels ${diffPixels} (fail-closed)`);
  }
  const topRegionsArray = Array.isArray(diff.topRegions) ? diff.topRegions : null;
  if (diff.topRegions !== undefined && diff.topRegions !== null && !topRegionsArray) {
    reasons.push(`visualDiff.topRegions must be an array, got ${describeValue(diff.topRegions)}`);
  }
  if (statsUsable && diffPixels > 0 && Number.isInteger(topRegionsRaw) && topRegionsRaw > 0
    && (!topRegionsArray || topRegionsArray.length === 0)) {
    reasons.push('visualDiff.topRegions empty or missing while diffPixels > 0 (fail-closed)');
  }
  if (!statsUsable) return { reasons, stats: null, hotspot: null, hotspotTiles };
  if (includePixelGate && configOk) {
    const gateStats = {
      width,
      height,
      totalPixels: countedPixels,
      diffPixels,
      diffRatio,
      maxChannelDiff,
      inkMass,
      meanAbsDiff,
      // M27: carry the diff's own tolerance so evaluatePixelGate can
      // distinguish legitimate sub-tolerance residue (diffPixels 0 with
      // magnitudes bounded by tolerance) from forged magnitudes. A
      // diff/threshold tolerance disagreement already failed closed
      // above; absent diff tolerance falls back to the threshold one.
      tolerance: numOrNull(diff.tolerance)
        ?? (typeof thresholds.tolerance === 'number' && Number.isFinite(thresholds.tolerance) ? thresholds.tolerance : 0),
    };
    const pixelThresholds = {};
    for (const key of PIXEL_THRESHOLD_KEYS) pixelThresholds[key] = thresholds[key];
    let verdict;
    try {
      verdict = evaluatePixelGate(gateStats, pixelThresholds);
    } catch (err) {
      verdict = { pass: false, reasons: [`pixel gate evaluation failed: ${errorMessage(err)}`] };
    }
    for (const reason of verdict.reasons) reasons.push(`pixel gate: ${reason}`);
  }
  if (hotspotTiles > thresholds.maxHotspotTiles && Number.isInteger(thresholds.maxHotspotTiles)) {
    reasons.push(`hotspot tiles ${hotspotTiles} exceeds maxHotspotTiles ${thresholds.maxHotspotTiles}`);
  }
  const stats = {
    width,
    height,
    totalPixels: totalPixelsRaw,
    countedPixels,
    diffPixels,
    diffRatio,
    maxChannelDiff,
    meanAbsDiff,
    inkMass,
    tolerance: typeof thresholds.tolerance === 'number' && Number.isFinite(thresholds.tolerance)
      ? thresholds.tolerance
      : null,
    tileSize: numOrNull(diff.tileSize) ?? (Number.isInteger(tileSizeRaw) && tileSizeRaw > 0 ? tileSizeRaw : DEFAULT_SAMPLE_GATE_TILE_SIZE),
    boundingBox: sanitizeBoundingBox(diff.diffBoundingBox),
  };
  const hotspotObj = {
    tileSize: stats.tileSize,
    grid: sanitizeGrid(diff.grid),
    hotspotTiles,
    maxHotspotTiles: typeof thresholds.maxHotspotTiles === 'number' && Number.isFinite(thresholds.maxHotspotTiles)
      ? thresholds.maxHotspotTiles
      : null,
    topRegions: topRegionsArray ? topRegionsArray.slice(0, MAX_SANITIZED_TOP_REGIONS).map(sanitizeTopRegion) : [],
  };
  return { reasons, stats, hotspot: hotspotObj, hotspotTiles };
}

/**
 * Cross-check a caller-provided visualDiff against the diff computed from the
 * supplied screenshots. Missing or mismatched stats fail closed.
 */
function crossCheckProvidedDiff(provided, computed, reasons) {
  const fields = [
    'width', 'height', 'totalPixels', 'maskedPixels', 'countedPixels',
    'diffPixels', 'diffRatio', 'maxChannelDiff', 'meanAbsDiff', 'inkMass', 'tolerance',
  ];
  for (const key of fields) {
    const computedValue = numOrNull(computed[key]);
    if (computedValue === null) continue;
    const providedValue = key === 'maskedPixels' && (provided.maskedPixels === undefined || provided.maskedPixels === null)
      ? 0
      : numOrNull(provided[key]);
    if (providedValue === null) {
      reasons.push(`provided visualDiff.${key} is missing or non-numeric (fail-closed)`);
    } else if (providedValue !== computedValue) {
      reasons.push(`provided visualDiff.${key} ${providedValue} disagrees with computed diff ${computedValue} (fail-closed)`);
    }
  }
}

function validateViewportLabel(value) {
  if (!isPlainObjectLike(value)) return null;
  return {
    width: numOrNull(value.width),
    height: numOrNull(value.height),
    dpr: numOrNull(value.dpr),
  };
}

function makeCheck(id, pass, reasons, extra = {}) {
  return { id, pass: Boolean(pass), status: 'evaluated', reasons: [...reasons], ...extra };
}

/**
 * M1412: normalize/validate golden pixel-gate path options for the pure
 * evaluator (never throws; malformed values land in `problems` and fail the
 * sample check closed).
 */
function collectGoldenGateConfig(src, opts) {
  const rawCheckpoints = src.checkpointGoldens !== undefined ? src.checkpointGoldens : opts.checkpointGoldens;
  const rawGolden = src.goldenPath !== undefined
    ? src.goldenPath
    : (src.golden !== undefined ? src.golden
      : (opts.goldenPath !== undefined ? opts.goldenPath : opts.golden));
  const rawTol = src.pixelTol !== undefined
    ? src.pixelTol
    : (src.pixelTolerance !== undefined ? src.pixelTolerance
      : (opts.pixelTol !== undefined ? opts.pixelTol : opts.pixelTolerance));
  const problems = [];
  let norm = { checkpoints: [], problems: [] };
  if (rawCheckpoints !== undefined && rawCheckpoints !== null) {
    norm = normalizeCheckpointGoldens(rawCheckpoints);
    problems.push(...norm.problems);
  }
  let goldenPath = null;
  let goldenRequested = false;
  if (rawGolden !== undefined && rawGolden !== null) {
    goldenRequested = true;
    if (typeof rawGolden !== 'string' || rawGolden.trim() === '') {
      problems.push(`golden path must be a non-blank string, got ${describeValue(rawGolden)}`);
    } else {
      goldenPath = rawGolden.trim();
    }
  }
  let pixelTol = null;
  if (rawTol !== undefined && rawTol !== null) {
    if (typeof rawTol === 'boolean') {
      problems.push(`pixelTol must be a finite number >= 0, got ${describeValue(rawTol)}`);
    } else {
      const n = typeof rawTol === 'number' ? rawTol
        : (typeof rawTol === 'string' && rawTol.trim() !== '' ? Number(rawTol) : Number.NaN);
      if (!Number.isFinite(n) || n < 0) problems.push(`pixelTol must be a finite number >= 0, got ${describeValue(rawTol)}`);
      else pixelTol = n;
    }
  }
  const checkpointsRequested = norm.checkpoints.length > 0
    || (Array.isArray(rawCheckpoints) && rawCheckpoints.length > 0)
    || (rawCheckpoints !== undefined && rawCheckpoints !== null
      && (typeof rawCheckpoints !== 'object' || (isPlainObjectLike(rawCheckpoints) && Object.keys(rawCheckpoints).length > 0)));
  return {
    requested: checkpointsRequested || goldenRequested || problems.length > 0,
    checkpointGoldens: norm.checkpoints,
    goldenPath,
    goldenRequested,
    pixelTol,
    problems,
  };
}

/**
 * M1412: validate the runner report's optional `pixel` block. Appends
 * fail-closed problems; requires `pixel.pass === true`, a finite tolerance,
 * array checkpoints with every entry passing / not missing, and passing
 * `pixel.final` when present. When golden paths were supplied by the caller
 * every requested checkpoint golden must appear passing and `pixel.final`
 * must exist/pass for a final golden; the reported tolerance must agree with
 * the requested tolerance (default 24).
 */
function validateReportPixelBlock(pixel, goldenConfig, problems) {
  if (!isPlainObjectLike(pixel)) {
    problems.push(`sample report pixel must be a plain object, got ${describeValue(pixel)}`);
    return;
  }
  if (pixel.pass !== true) problems.push(`sample report pixel.pass must be true, got ${describeValue(pixel.pass)}`);
  if (typeof pixel.tolerance !== 'number' || !Number.isFinite(pixel.tolerance) || pixel.tolerance < 0) {
    problems.push(`sample report pixel.tolerance must be a finite number >= 0, got ${describeValue(pixel.tolerance)}`);
  }
  const checkpoints = pixel.checkpoints;
  if (!Array.isArray(checkpoints)) {
    problems.push(`sample report pixel.checkpoints must be an array, got ${describeValue(checkpoints)}`);
  } else {
    for (let i = 0; i < checkpoints.length; i += 1) {
      const cp = checkpoints[i];
      if (!isPlainObjectLike(cp)) {
        problems.push(`sample report pixel.checkpoints[${i}] must be a plain object`);
        continue;
      }
      if (typeof cp.name !== 'string' || cp.name.length === 0) {
        problems.push(`sample report pixel.checkpoints[${i}].name must be a non-empty string, got ${describeValue(cp.name)}`);
      }
      const label = typeof cp.name === 'string' && cp.name ? cp.name : `#${i}`;
      if (cp.pass !== true) problems.push(`pixel gate checkpoint "${label}" pass must be true, got ${describeValue(cp.pass)}`);
      if (cp.missing === true) problems.push(`pixel gate checkpoint "${label}" is marked missing (fail-closed)`);
      if (typeof cp.diffRatio !== 'number' || !Number.isFinite(cp.diffRatio) || cp.diffRatio < 0) {
        problems.push(`pixel gate checkpoint "${label}" diffRatio must be a finite number >= 0, got ${describeValue(cp.diffRatio)}`);
      }
    }
  }
  if (own(pixel, 'final') && pixel.final !== null && pixel.final !== undefined) {
    const f = pixel.final;
    if (!isPlainObjectLike(f)) {
      problems.push(`sample report pixel.final must be a plain object, got ${describeValue(f)}`);
    } else {
      if (f.pass !== true) problems.push(`pixel gate final screenshot pass must be true, got ${describeValue(f.pass)}`);
      if (f.missing === true) problems.push('pixel gate final screenshot is marked missing (fail-closed)');
    }
  }
  if (goldenConfig.requested) {
    const cpsList = Array.isArray(checkpoints) ? checkpoints : [];
    for (const req of goldenConfig.checkpointGoldens) {
      const found = cpsList.find((cp) => isPlainObjectLike(cp) && cp.name === req.name);
      if (!found) {
        problems.push(`pixel gate requested checkpoint golden "${req.name}" missing from sample report pixel.checkpoints (fail-closed)`);
      } else {
        if (found.pass !== true) problems.push(`pixel gate requested checkpoint golden "${req.name}" pass !== true`);
        if (found.missing === true) problems.push(`pixel gate requested checkpoint golden "${req.name}" marked missing`);
      }
    }
    if (goldenConfig.goldenRequested) {
      if (!isPlainObjectLike(pixel.final)) {
        problems.push('pixel gate requested final --golden comparison but sample report pixel.final missing (fail-closed)');
      } else if (pixel.final.pass !== true) {
        problems.push(`pixel gate requested final --golden comparison but pixel.final.pass must be true, got ${describeValue(pixel.final.pass)}`);
      }
    }
    const expectedTol = goldenConfig.pixelTol !== null ? goldenConfig.pixelTol : DEFAULT_PIXEL_TOLERANCE;
    if (typeof pixel.tolerance === 'number' && Number.isFinite(pixel.tolerance) && pixel.tolerance !== expectedTol) {
      problems.push(`pixel gate tolerance mismatch: sample report pixel.tolerance ${pixel.tolerance} vs expected ${expectedTol} (fail-closed)`);
    }
  }
}

function failClosedSampleGateReport(message) {
  const reason = `sample gate evaluation failed closed: ${message}`;
  const checks = {};
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    checks[id] = makeCheck(id, false, [reason]);
  }
  checks.sample.reportSchema = null;
  checks.sample.reportPass = null;
  checks.sample.exitCode = null;
  checks.sample.exitCodeInferred = false;
  checks.sample.gameId = null;
  checks['zero-dom'].zeroDomPass = null;
  checks.console.consoleErrorCount = null;
  checks.console.pageErrorCount = null;
  checks.runtime.runtimeErrorCount = null;
  checks.runtime.webhostErrorCount = null;
  checks.diagnostics.frameCount = null;
  checks.diagnostics.errorCount = null;
  checks.diagnostics.scriptsFailed = null;
  checks.screenshot.original = emptyScreenshotEvidence(null);
  checks.screenshot.air = emptyScreenshotEvidence(null);
  checks.visual.source = null;
  checks.visual.stats = null;
  checks.visual.hotspot = null;
  return {
    schema: SAMPLE_GATE_SCHEMA,
    schemaVersion: SAMPLE_GATE_SCHEMA_VERSION,
    pass: false,
    ok: false,
    gameId: null,
    viewport: { width: null, height: null, dpr: null },
    requestedViewport: null,
    thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    checks,
    failedChecks: [...SAMPLE_GATE_CHECK_IDS],
    reasons: SAMPLE_GATE_CHECK_IDS.map((id) => `${id}: ${reason}`),
  };
}

/**
 * Pure sample-gate evaluation. `input`:
 * `{ gameId, sampleReport, sampleExitCode, zeroDomPass, consoleErrorCount,
 * pageErrorCount, runtimeErrorCount, webhostErrorCount, runtimeErrors,
 * originalBytes, airBytes, originalScreenshot, airScreenshot, visualDiff,
 * viewport, requestedViewport, extraReasons, thresholds/pixelThresholds,
 * maxDiffPixels/maxDiffRatio/maxChannelDiff/maxInkMass/maxHotspotTiles,
 * tolerance, tileSize, topRegions, requireVisual }`; `options` accepts the
 * same threshold/tolerance/tileSize/topRegions/requireVisual slots and wins
 * on conflict. When `originalBytes` and `airBytes` are both supplied the
 * visual diff is computed from them and a supplied `visualDiff` is only
 * cross-checked (mismatch fails closed); a standalone `visualDiff` is used
 * only when screenshot bytes are absent. Never throws; identical inputs
 * produce identical reports and every returned report is JSON-serializable.
 */
export function evaluateSampleGate(input = {}, options = {}) {
  try {
    return evaluateSampleGateInner(input, options);
  } catch (err) {
    return failClosedSampleGateReport(errorMessage(err));
  }
}

function evaluateSampleGateInner(input = {}, options = {}) {
  const src = isPlainObjectLike(input) ? input : {};
  const opts = isPlainObjectLike(options) ? options : {};
  const reportInput = own(src, 'sampleReport') ? src.sampleReport : src.report;

  const { thresholds, problems: thresholdProblems } = resolveSampleGateThresholds(src, opts);
  const tileSizeRaw = opts.tileSize !== undefined ? opts.tileSize
    : (src.tileSize !== undefined ? src.tileSize : DEFAULT_SAMPLE_GATE_TILE_SIZE);
  const tileSizeValid = Number.isInteger(tileSizeRaw) && tileSizeRaw > 0;
  const topRegionsRaw = opts.topRegions !== undefined ? opts.topRegions
    : (src.topRegions !== undefined ? src.topRegions : DEFAULT_SAMPLE_GATE_TOP_REGIONS);
  const topRegionsValid = Number.isInteger(topRegionsRaw) && topRegionsRaw >= 0;
  const requireVisual = opts.requireVisual === true || src.requireVisual === true;
  const goldenConfig = collectGoldenGateConfig(src, opts);

  const visualConfigProblems = [...thresholdProblems];
  if (!tileSizeValid) {
    visualConfigProblems.push(`tileSize must be a positive integer, got ${describeValue(tileSizeRaw)}`);
  }
  if (!topRegionsValid) {
    visualConfigProblems.push(`topRegions must be a non-negative integer, got ${describeValue(topRegionsRaw)}`);
  }

  const report = isPlainObjectLike(reportInput) ? reportInput : null;

  // ---- sample check ----
  const sampleReasons = [];
  let exitCode = null;
  let exitCodeInferred = false;
  let resolvedGameId = null;
  if (reportInput !== undefined && reportInput !== null && !report) {
    sampleReasons.push(`sampleReport must be a plain object, got ${describeValue(reportInput)}`);
  }
  if (!report) {
    sampleReasons.push('sample runner report missing (fail-closed)');
  } else {
    if (report.schema !== SAMPLE_REPORT_SCHEMA) {
      sampleReasons.push(`sample report schema must be ${JSON.stringify(SAMPLE_REPORT_SCHEMA)}, got ${describeValue(report.schema)}`);
    }
    if (report.pass !== true) {
      sampleReasons.push(`sample report pass must be true, got ${describeValue(report.pass)}`);
    }
    const rawExitCode = src.sampleExitCode !== undefined ? src.sampleExitCode : opts.sampleExitCode;
    if (rawExitCode === undefined || rawExitCode === null) {
      exitCodeInferred = true;
      exitCode = report.pass === true ? 0 : 1;
    } else if (typeof rawExitCode === 'number' && Number.isInteger(rawExitCode)) {
      exitCode = rawExitCode;
    } else {
      sampleReasons.push(`sampleExitCode must be an integer, got ${describeValue(rawExitCode)}`);
    }
    if (exitCode !== null && exitCode !== 0) {
      sampleReasons.push(`sample runner exit code must be 0, got ${exitCode}${exitCodeInferred ? ' (inferred from report.pass)' : ''}`);
    }
    if (own(report, 'failedChecks')) {
      if (!Array.isArray(report.failedChecks)) {
        sampleReasons.push(`sample report failedChecks must be an array, got ${describeValue(report.failedChecks)}`);
      } else if (report.failedChecks.length > 0) {
        sampleReasons.push(`sample report failedChecks non-empty: ${report.failedChecks.map((f) => String(f)).join(', ')}`);
      }
    }
    if (report.ok !== true) {
      sampleReasons.push(`sample report ok must be true, got ${describeValue(report.ok)}`);
    }
    if (own(report, 'reasons')) {
      if (!Array.isArray(report.reasons)) {
        sampleReasons.push(`sample report reasons must be an array, got ${describeValue(report.reasons)}`);
      } else if (report.reasons.length > 0) {
        sampleReasons.push(`sample report reasons non-empty: ${report.reasons.slice(0, 3).map((r) => String(r)).join('; ')}`);
      }
    }
    // M1412 strict hard gate: scripted steps must not be silently ignored.
    const rawStepsPass = report.stepsPass;
    if (own(report, 'stepsPass') && rawStepsPass !== undefined && rawStepsPass !== null && typeof rawStepsPass !== 'boolean') {
      sampleReasons.push(`sample report stepsPass must be a boolean or null, got ${describeValue(rawStepsPass)}`);
    }
    if (rawStepsPass === false) sampleReasons.push('sample report stepsPass === false');
    // M1512: top-level stepsTimedOut mirror must never claim a timeout passed;
    // legacy/synthetic reports omit the field entirely and stay accepted.
    if (own(report, 'stepsTimedOut')) {
      if (typeof report.stepsTimedOut !== 'boolean') {
        sampleReasons.push(`sample report stepsTimedOut must be a boolean, got ${describeValue(report.stepsTimedOut)}`);
      } else if (report.stepsTimedOut === true) {
        sampleReasons.push('sample report stepsTimedOut === true');
      }
    }
    let stepsObject = null;
    if (report.steps !== undefined && report.steps !== null) {
      if (!isPlainObjectLike(report.steps)) {
        sampleReasons.push(`sample report steps must be a plain object or null, got ${describeValue(report.steps)}`);
      } else {
        stepsObject = report.steps;
      }
    }
    if (stepsObject) {
      const stepsList = Array.isArray(stepsObject.list) ? stepsObject.list : null;
      const stepsCount = typeof stepsObject.count === 'number' && Number.isInteger(stepsObject.count) && stepsObject.count >= 0
        ? stepsObject.count : null;
      const stepsRequested = (stepsCount !== null && stepsCount > 0) || (stepsList !== null && stepsList.length > 0);
      if (own(stepsObject, 'pass') && typeof stepsObject.pass !== 'boolean') {
        sampleReasons.push(`sample report steps.pass must be a boolean, got ${describeValue(stepsObject.pass)}`);
      } else if (stepsRequested && stepsObject.pass === false) {
        sampleReasons.push('sample report steps.pass === false');
      }
      if (own(stepsObject, 'timedOut') && typeof stepsObject.timedOut !== 'boolean') {
        sampleReasons.push(`sample report steps.timedOut must be a boolean, got ${describeValue(stepsObject.timedOut)}`);
      } else if (stepsObject.timedOut === true) {
        sampleReasons.push('sample report steps.timedOut === true');
      }
      if (stepsList) {
        const failedSteps = stepsList.filter((s) => !isPlainObjectLike(s) || s.ok !== true);
        if (failedSteps.length > 0) sampleReasons.push(`sample report steps.list has ${failedSteps.length} failed step(s)`);
      } else if (own(stepsObject, 'list') && stepsObject.list !== null) {
        sampleReasons.push(`sample report steps.list must be an array, got ${describeValue(stepsObject.list)}`);
      }
      if (own(stepsObject, 'count') && stepsCount === null) {
        sampleReasons.push(`sample report steps.count must be a non-negative integer, got ${describeValue(stepsObject.count)}`);
      } else if (stepsRequested && rawStepsPass !== true) {
        sampleReasons.push(`sample report steps requested (count ${stepsCount !== null ? stepsCount : (stepsList ? stepsList.length : 0)}) but stepsPass is not true (got ${describeValue(rawStepsPass)})`);
      }
    }
    // M1512 defense-in-depth: checkpoint records must carry live metrics
    // (`metrics.present === true`); malformed or metrics-less checkpoints fail
    // closed so a checkpoint never reads as passing without a live sample.
    if (own(report, 'checkpoints') && report.checkpoints !== null && report.checkpoints !== undefined) {
      if (!Array.isArray(report.checkpoints)) {
        sampleReasons.push(`sample report checkpoints must be an array or null, got ${describeValue(report.checkpoints)}`);
      } else {
        const badCheckpoints = report.checkpoints.filter((cp) => !isPlainObjectLike(cp)
          || !isPlainObjectLike(cp.metrics) || cp.metrics.present !== true);
        if (badCheckpoints.length > 0) {
          sampleReasons.push(`sample report checkpoints have ${badCheckpoints.length} entr${badCheckpoints.length === 1 ? 'y' : 'ies'} without metrics.present === true (fail-closed)`);
        }
      }
    }
    // M1412 golden pixel gate: any report.pixel block must itself pass; golden
    // path callers additionally require report.pixel + every requested
    // checkpoint/final entry to be present and passing.
    const pixelProblems = [];
    if (own(report, 'pixel') && report.pixel !== null && report.pixel !== undefined) {
      validateReportPixelBlock(report.pixel, goldenConfig, pixelProblems);
    } else if (goldenConfig.requested) {
      pixelProblems.push('pixel gate requested by golden paths but sample report pixel block missing (fail-closed)');
    }
    for (const problem of goldenConfig.problems) pixelProblems.push(`golden options: ${problem}`);
    for (const problem of pixelProblems) sampleReasons.push(`pixel gate: ${problem}`);
  }
  const reportGameId = report && typeof report.gameId === 'string' && report.gameId ? report.gameId : null;
  if (report && !reportGameId) sampleReasons.push('sample report gameId missing (fail-closed)');
  let inputGameId = null;
  const rawInputGameId = src.gameId !== undefined ? src.gameId : opts.gameId;
  if (rawInputGameId !== undefined && rawInputGameId !== null) {
    try {
      inputGameId = validateGameId(String(rawInputGameId));
    } catch (err) {
      sampleReasons.push(`gameId invalid: ${errorMessage(err)}`);
    }
  }
  if (inputGameId && reportGameId && inputGameId !== reportGameId) {
    sampleReasons.push(`gameId mismatch: input ${JSON.stringify(inputGameId)} vs sample report ${JSON.stringify(reportGameId)}`);
  }
  resolvedGameId = inputGameId || reportGameId;
  const sampleCheck = makeCheck('sample', sampleReasons.length === 0, sampleReasons, {
    reportSchema: report && typeof report.schema === 'string' ? report.schema : null,
    reportPass: report ? report.pass === true : null,
    exitCode,
    exitCodeInferred,
    gameId: resolvedGameId,
  });

  // ---- zero-dom check ----
  const zeroDomReasons = [];
  const reportZeroDom = report && isPlainObjectLike(report.zeroDom) ? report.zeroDom : null;
  let reportZeroDomPass = null;
  if (report && !reportZeroDom) {
    zeroDomReasons.push('sample report zeroDom block missing or malformed (fail-closed)');
  } else if (reportZeroDom) {
    if (!own(reportZeroDom, 'pass')) {
      zeroDomReasons.push('sample report zeroDom.pass missing (fail-closed)');
    } else if (typeof reportZeroDom.pass !== 'boolean') {
      zeroDomReasons.push(`zeroDom.pass must be a boolean, got ${describeValue(reportZeroDom.pass)}`);
    } else {
      reportZeroDomPass = reportZeroDom.pass;
    }
  }
  const zeroDomOverride = src.zeroDomPass !== undefined ? src.zeroDomPass : opts.zeroDomPass;
  let effectiveZeroDomPass = reportZeroDomPass;
  if (zeroDomOverride !== undefined) {
    if (typeof zeroDomOverride !== 'boolean') {
      zeroDomReasons.push(`zeroDomPass override must be a boolean, got ${describeValue(zeroDomOverride)}`);
    } else if (reportZeroDomPass === null) {
      zeroDomReasons.push('zeroDomPass override cannot substitute for a missing sample report zeroDom.pass (fail-closed)');
    } else if (zeroDomOverride !== reportZeroDomPass) {
      zeroDomReasons.push(`zeroDomPass override ${zeroDomOverride} conflicts with sample report value ${describeValue(reportZeroDomPass)} (fail-closed)`);
    }
  }
  if (!report) {
    zeroDomReasons.push('sample runner report missing (fail-closed)');
  } else if (reportZeroDomPass !== null && effectiveZeroDomPass !== true) {
    zeroDomReasons.push(`zeroDom.pass must be true, got ${describeValue(effectiveZeroDomPass)}`);
  }
  if (reportZeroDom && own(reportZeroDom, 'reasons') && !Array.isArray(reportZeroDom.reasons)) {
    zeroDomReasons.push(`sample report zeroDom.reasons must be an array, got ${describeValue(reportZeroDom.reasons)}`);
  } else if (reportZeroDom && Array.isArray(reportZeroDom.reasons) && reportZeroDom.reasons.length > 0 && reportZeroDomPass === true) {
    zeroDomReasons.push(`sample report zeroDom.reasons non-empty despite pass=true: ${reportZeroDom.reasons.map((r) => String(r)).slice(0, 3).join('; ')}`);
  }
  const zeroDomCheck = makeCheck('zero-dom', zeroDomReasons.length === 0, zeroDomReasons, {
    zeroDomPass: effectiveZeroDomPass,
  });

  // ---- console check ----
  const consoleReasons = [];
  const reportConsole = report && isPlainObjectLike(report.console) ? report.console : null;
  if (report && !reportConsole) {
    consoleReasons.push('sample report console block missing or malformed (fail-closed)');
  }
  const consoleCount = resolveCount(
    'consoleErrorCount',
    reportConsole && own(reportConsole, 'consoleErrorCount') ? reportConsole.consoleErrorCount : undefined,
    src.consoleErrorCount !== undefined ? src.consoleErrorCount : opts.consoleErrorCount,
  );
  const pageCount = resolveCount(
    'pageErrorCount',
    reportConsole && own(reportConsole, 'pageErrorCount') ? reportConsole.pageErrorCount : undefined,
    src.pageErrorCount !== undefined ? src.pageErrorCount : opts.pageErrorCount,
  );
  consoleReasons.push(...consoleCount.problems, ...pageCount.problems);
  if (consoleCount.value !== null && consoleCount.value > 0) {
    consoleReasons.push(`consoleErrorCount must be 0, got ${consoleCount.value}`);
  }
  if (pageCount.value !== null && pageCount.value > 0) {
    consoleReasons.push(`pageErrorCount must be 0, got ${pageCount.value}`);
  }
  if (reportConsole && reportConsole.pass === false) {
    consoleReasons.push('sample report console.pass === false');
  }
  const consoleCheck = makeCheck('console', consoleReasons.length === 0, consoleReasons, {
    consoleErrorCount: consoleCount.value,
    pageErrorCount: pageCount.value,
  });

  // ---- runtime check ----
  const runtimeReasons = [];
  const reportRuntime = report && isPlainObjectLike(report.runtimeErrors) ? report.runtimeErrors : null;
  if (report && !reportRuntime) {
    runtimeReasons.push('sample report runtimeErrors block missing or malformed (fail-closed)');
  }
  const runtimeOverrideObj = isPlainObjectLike(src.runtimeErrors) ? src.runtimeErrors
    : (isPlainObjectLike(opts.runtimeErrors) ? opts.runtimeErrors : null);
  const runtimeCount = resolveCount(
    'runtimeErrorCount',
    reportRuntime && own(reportRuntime, 'count') ? reportRuntime.count : undefined,
    src.runtimeErrorCount !== undefined ? src.runtimeErrorCount
      : (opts.runtimeErrorCount !== undefined ? opts.runtimeErrorCount
        : (runtimeOverrideObj && own(runtimeOverrideObj, 'count') ? runtimeOverrideObj.count : undefined)),
  );
  const webhostCount = resolveCount(
    'webhostErrorCount',
    reportRuntime && own(reportRuntime, 'webhostErrorCount') ? reportRuntime.webhostErrorCount : undefined,
    src.webhostErrorCount !== undefined ? src.webhostErrorCount
      : (opts.webhostErrorCount !== undefined ? opts.webhostErrorCount
        : (runtimeOverrideObj && own(runtimeOverrideObj, 'webhostErrorCount') ? runtimeOverrideObj.webhostErrorCount : undefined)),
  );
  runtimeReasons.push(...runtimeCount.problems, ...webhostCount.problems);
  if (runtimeCount.value !== null && runtimeCount.value > 0) {
    runtimeReasons.push(`runtimeErrorCount must be 0, got ${runtimeCount.value}`);
  }
  if (webhostCount.value !== null && webhostCount.value > 0) {
    runtimeReasons.push(`webhostErrorCount must be 0, got ${webhostCount.value}`);
  }
  const reportDiagnostics = report && isPlainObjectLike(report.diagnostics) ? report.diagnostics : null;
  if (reportRuntime && own(reportRuntime, 'count')
    && reportDiagnostics && own(reportDiagnostics, 'runtimeErrorCount')
    && reportRuntime.count !== reportDiagnostics.runtimeErrorCount) {
    runtimeReasons.push(`runtime error count conflicts: runtimeErrors.count ${describeValue(reportRuntime.count)} vs diagnostics.runtimeErrorCount ${describeValue(reportDiagnostics.runtimeErrorCount)} (fail-closed)`);
  }
  if (reportRuntime && own(reportRuntime, 'webhostErrorCount')
    && reportDiagnostics && own(reportDiagnostics, 'webhostErrorCount')
    && reportRuntime.webhostErrorCount !== reportDiagnostics.webhostErrorCount) {
    runtimeReasons.push(`webhost error count conflicts: runtimeErrors.webhostErrorCount ${describeValue(reportRuntime.webhostErrorCount)} vs diagnostics.webhostErrorCount ${describeValue(reportDiagnostics.webhostErrorCount)} (fail-closed)`);
  }
  if (reportRuntime && Array.isArray(reportRuntime.errors)
    && typeof reportRuntime.count === 'number' && Number.isInteger(reportRuntime.count)
    && reportRuntime.errors.length > reportRuntime.count) {
    runtimeReasons.push(`runtimeErrors.errors lists ${reportRuntime.errors.length} row(s) but count is ${reportRuntime.count} (fail-closed)`);
  }
  const runtimeCheck = makeCheck('runtime', runtimeReasons.length === 0, runtimeReasons, {
    runtimeErrorCount: runtimeCount.value,
    webhostErrorCount: webhostCount.value,
  });

  // ---- diagnostics check ----
  const diagnosticsReasons = [];
  let frameCount = null;
  let diagnosticsErrorCount = null;
  let scriptsFailed = null;
  if (!reportDiagnostics) {
    diagnosticsReasons.push(report ? 'boot diagnostics missing (fail-closed)' : 'sample runner report missing (fail-closed)');
  } else {
    frameCount = numOrNull(reportDiagnostics.frameCount);
    const errCount = resolveCount(
      'diagnostics.errorCount',
      own(reportDiagnostics, 'errorCount') ? reportDiagnostics.errorCount : undefined,
      undefined,
    );
    diagnosticsReasons.push(...errCount.problems);
    diagnosticsErrorCount = errCount.value;
    if (diagnosticsErrorCount !== null && diagnosticsErrorCount > 0) {
      diagnosticsReasons.push(`diagnostics.errorCount must be 0, got ${diagnosticsErrorCount}`);
    }
    const scripts = isPlainObjectLike(reportDiagnostics.scripts) ? reportDiagnostics.scripts : null;
    const failed = resolveCount(
      'diagnostics.scripts.failed',
      scripts && own(scripts, 'failed') ? scripts.failed : undefined,
      undefined,
    );
    diagnosticsReasons.push(...failed.problems);
    scriptsFailed = failed.value;
    if (scriptsFailed !== null && scriptsFailed > 0) {
      diagnosticsReasons.push(`diagnostics.scripts.failed must be 0, got ${scriptsFailed}`);
    }
  }
  const diagnosticsCheck = makeCheck('diagnostics', diagnosticsReasons.length === 0, diagnosticsReasons, {
    frameCount,
    errorCount: diagnosticsErrorCount,
    scriptsFailed,
  });

  // ---- screenshot check ----
  const screenshotProblems = [];
  const originalEvidence = resolveScreenshotEvidence({
    label: 'original',
    bytesInput: src.originalBytes,
    summary: src.originalScreenshot !== undefined ? src.originalScreenshot : opts.originalScreenshot,
    problems: screenshotProblems,
  });
  const reportScreenshot = report && isPlainObjectLike(report.screenshot) ? report.screenshot : null;
  const airEvidence = resolveScreenshotEvidence({
    label: 'air',
    bytesInput: src.airBytes,
    summary: src.airScreenshot !== undefined ? src.airScreenshot
      : (opts.airScreenshot !== undefined ? opts.airScreenshot : reportScreenshot),
    problems: screenshotProblems,
  });
  const airBytesArr = toByteArray(src.airBytes);
  if (airBytesArr && airBytesArr.byteLength > 0 && reportScreenshot
    && typeof reportScreenshot.byteLength === 'number' && Number.isInteger(reportScreenshot.byteLength)
    && reportScreenshot.byteLength !== airBytesArr.byteLength) {
    screenshotProblems.push(`air screenshot byteLength ${airBytesArr.byteLength} does not match sample report ${reportScreenshot.byteLength} (stale or truncated, fail-closed)`);
  }
  if (reportScreenshot && airBytesArr && airBytesArr.byteLength > 0
    && reportScreenshot.sha256 !== undefined && reportScreenshot.sha256 !== null) {
    if (typeof reportScreenshot.sha256 === 'string' && SHA256_HEX_RE.test(reportScreenshot.sha256)) {
      if (reportScreenshot.sha256.toLowerCase() !== sha256Hex(airBytesArr)) {
        screenshotProblems.push(`air screenshot sha256 ${reportScreenshot.sha256} conflicts with supplied bytes ${sha256Hex(airBytesArr)} (fail-closed)`);
      }
    } else {
      screenshotProblems.push(`sample report screenshot.sha256 must be 64 hex characters, got ${describeValue(reportScreenshot.sha256)}`);
    }
  }
  if (reportScreenshot && reportScreenshot.present !== true) {
    screenshotProblems.push('sample report screenshot.present !== true (fail-closed)');
  }
  if (reportScreenshot) {
    // M1412 strict hard gate: capture/settle/frame-wait/CDP errors recorded on
    // the screenshot evidence fail closed even when bytes were returned.
    if (own(reportScreenshot, 'errors')) {
      const shotErrors = reportScreenshot.errors;
      if (!Array.isArray(shotErrors)) {
        screenshotProblems.push(`sample report screenshot.errors must be an array, got ${describeValue(shotErrors)}`);
      } else if (shotErrors.length > 0) {
        screenshotProblems.push(`sample report screenshot.errors non-empty: ${shotErrors.slice(0, 3).map((e) => String(e)).join('; ')}`);
      }
    }
    if (reportScreenshot.settleStable === false) {
      screenshotProblems.push('sample report screenshot.settleStable === false (stage settle failed, fail-closed)');
    }
    // M1512: a canvas-toDataURL fallback capture is never a passing screenshot,
    // even when the report forged empty errors / pass=true.
    if (reportScreenshot.fallback === true || reportScreenshot.via === 'canvas-toDataURL') {
      screenshotProblems.push('sample report screenshot fallback === true (captured via canvas-toDataURL rescue, fail-closed)');
    } else if (own(reportScreenshot, 'fallback') && reportScreenshot.fallback !== undefined
      && typeof reportScreenshot.fallback !== 'boolean') {
      screenshotProblems.push(`sample report screenshot.fallback must be a boolean, got ${describeValue(reportScreenshot.fallback)}`);
    }
  }
  if (originalEvidence.present !== true) {
    screenshotProblems.push('original screenshot evidence is not present (fail-closed)');
  }
  if (airEvidence.present !== true) {
    screenshotProblems.push('air screenshot evidence is not present (fail-closed)');
  }
  const screenshotCheck = makeCheck('screenshot', screenshotProblems.length === 0, screenshotProblems, {
    original: originalEvidence,
    air: airEvidence,
  });

  // ---- visual check ----
  // Trust boundary: when both original and AIR bytes are supplied the pixel
  // diff is ALWAYS computed from those bytes and drives the verdict. A
  // caller-provided `visualDiff` alongside bytes is only cross-checked (any
  // mismatch/conflict fails closed) and never replaces the computed diff;
  // standalone `visualDiff` (no screenshot bytes) is trusted as the diff
  // source because there is nothing to compare it against.
  const visualReasons = [...visualConfigProblems];
  let visualStatus = 'skipped';
  let visualSource = null;
  let visualStats = null;
  let hotspot = null;
  const providedDiffInput = src.visualDiff !== undefined ? src.visualDiff : opts.visualDiff;
  const providedDiff = isPlainObjectLike(providedDiffInput) ? providedDiffInput : null;
  if (providedDiffInput !== undefined && providedDiffInput !== null && !providedDiff) {
    visualReasons.push(`visualDiff must be a plain object, got ${describeValue(providedDiffInput)}`);
    visualStatus = 'evaluated';
  }
  const originalBytesArr = toByteArray(src.originalBytes);
  const hasOriginalBytes = Boolean(originalBytesArr && originalBytesArr.byteLength > 0);
  const hasAirBytes = Boolean(airBytesArr && airBytesArr.byteLength > 0);
  const screenshotBytesSupplied = (src.originalBytes !== undefined && src.originalBytes !== null)
    || (src.airBytes !== undefined && src.airBytes !== null);
  const configOk = visualConfigProblems.length === 0;
  const visualCtx = { thresholds, tileSizeRaw, topRegionsRaw, configOk, includePixelGate: true };
  let evaluatedVisual = null;

  if (hasOriginalBytes && hasAirBytes) {
    visualStatus = 'evaluated';
    let computedDiff = null;
    if (configOk) {
      try {
        computedDiff = computeVisualDiff(originalBytesArr, airBytesArr, {
          tolerance: thresholds.tolerance,
          tileSize: tileSizeRaw,
          topRegions: topRegionsRaw,
        });
        visualSource = 'computed';
      } catch (err) {
        visualReasons.push(`visual diff computation failed: ${errorMessage(err)}`);
      }
    }
    if (computedDiff) {
      evaluatedVisual = evaluateVisualDiffObject(computedDiff, visualCtx);
      visualReasons.push(...evaluatedVisual.reasons);
    }
    if (providedDiff) {
      const providedEvaluation = evaluateVisualDiffObject(providedDiff, {
        thresholds,
        tileSizeRaw,
        topRegionsRaw,
        configOk,
        includePixelGate: false,
      });
      for (const reason of providedEvaluation.reasons) {
        visualReasons.push(`provided visualDiff: ${reason}`);
      }
      if (computedDiff) {
        crossCheckProvidedDiff(providedDiff, computedDiff, visualReasons);
        if (providedEvaluation.hotspot && evaluatedVisual && evaluatedVisual.hotspot
          && providedEvaluation.hotspot.hotspotTiles !== evaluatedVisual.hotspot.hotspotTiles) {
          visualReasons.push(`provided visualDiff hotspot tiles ${providedEvaluation.hotspot.hotspotTiles} disagree with computed diff ${evaluatedVisual.hotspot.hotspotTiles} (fail-closed)`);
        }
      }
    }
  } else if (hasOriginalBytes !== hasAirBytes) {
    visualReasons.push('partial screenshot bytes: visual diff requires both original and air bytes (fail-closed)');
    visualStatus = 'evaluated';
  } else if (screenshotBytesSupplied) {
    // Byte inputs were supplied but neither side is valid non-empty PNG data:
    // fail closed instead of falling back to a trusted standalone visualDiff.
    visualReasons.push('supplied screenshot bytes are empty or invalid: visual diff requires both original and air bytes (fail-closed)');
    visualStatus = 'evaluated';
  } else if (providedDiff) {
    visualStatus = 'evaluated';
    visualSource = 'provided';
    evaluatedVisual = evaluateVisualDiffObject(providedDiff, visualCtx);
    visualReasons.push(...evaluatedVisual.reasons);
  }
  if (evaluatedVisual && evaluatedVisual.stats) {
    visualStats = evaluatedVisual.stats;
    hotspot = evaluatedVisual.hotspot;
  }

  if (visualConfigProblems.length > 0 && visualStatus === 'skipped') {
    visualStatus = 'evaluated';
  }
  if (visualStatus === 'skipped' && requireVisual) {
    visualReasons.push('visual diff required (requireVisual) but no visual evidence available (fail-closed)');
  }
  const visualPass = visualReasons.length === 0;
  const visualCheck = makeCheck('visual', visualPass, visualReasons, {
    source: visualSource,
    stats: visualStats,
    hotspot,
  });
  visualCheck.status = visualStatus;

  const checks = {
    sample: sampleCheck,
    'zero-dom': zeroDomCheck,
    console: consoleCheck,
    runtime: runtimeCheck,
    diagnostics: diagnosticsCheck,
    screenshot: screenshotCheck,
    visual: visualCheck,
  };
  const failedChecks = SAMPLE_GATE_CHECK_IDS.filter((id) => checks[id].pass !== true);
  const extraReasons = Array.isArray(src.extraReasons)
    ? src.extraReasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];
  const reasons = SAMPLE_GATE_CHECK_IDS.flatMap((id) => checks[id].reasons.map((r) => `${id}: ${r}`));
  for (const reason of extraReasons) reasons.push(reason);
  const pass = failedChecks.length === 0 && extraReasons.length === 0;

  let viewport = { width: null, height: null, dpr: null };
  const viewportLabel = validateViewportLabel(src.viewport) || validateViewportLabel(opts.viewport);
  if (visualStats) {
    viewport = {
      width: visualStats.width,
      height: visualStats.height,
      dpr: viewportLabel && viewportLabel.dpr !== null ? viewportLabel.dpr
        : numOrNull(report && isPlainObjectLike(report.runnerConfig) ? report.runnerConfig.dpr : null),
    };
  } else if (viewportLabel) {
    viewport = viewportLabel;
  }
  const requestedViewport = validateViewportLabel(src.requestedViewport) || validateViewportLabel(opts.requestedViewport);

  return {
    schema: SAMPLE_GATE_SCHEMA,
    schemaVersion: SAMPLE_GATE_SCHEMA_VERSION,
    pass,
    ok: pass,
    gameId: resolvedGameId,
    viewport,
    requestedViewport,
    thresholds: { ...thresholds },
    checks,
    failedChecks,
    reasons,
  };
}

/**
 * Exit code helper: 0 only when `report.pass === true`, `report.ok === true`
 * and every check is present, well-formed, passing and reason-free (the report is
 * cross-checked, mirroring `exitCodeForReport` in `browser-gate.mjs`).
 */
export function exitCodeForSampleGateReport(report) {
  if (!isPlainObjectLike(report)) return 1;
  if (report.schema !== SAMPLE_GATE_SCHEMA) return 1;
  if (report.pass !== true || report.ok !== true) return 1;
  if (!Array.isArray(report.reasons) || report.reasons.length > 0) return 1;
  if (!isPlainObjectLike(report.thresholds)) return 1;
  for (const key of Object.keys(report.thresholds)) {
    if (!THRESHOLD_KEYS.includes(key)) return 1;
  }
  for (const key of THRESHOLD_KEYS) {
    const value = report.thresholds[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 1;
  }
  if (report.thresholds.maxDiffRatio > 1 || report.thresholds.maxInkMass > 1) return 1;
  if (report.thresholds.maxChannelDiff > 255) return 1;
  if (report.thresholds.tolerance > 255) return 1;
  if (!Number.isInteger(report.thresholds.maxHotspotTiles)) return 1;
  if (!isPlainObjectLike(report.checks)) return 1;
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    const check = report.checks[id];
    if (!isPlainObjectLike(check) || check.id !== id || check.pass !== true || !Array.isArray(check.reasons) || check.reasons.length > 0) return 1;
    // A failed-status check may never be green via a flipped `pass`.
    // `skipped` stays green only with empty reasons (the real visual
    // skipped check carries no reasons); unknown/missing status is refused
    // only when it asserts failure.
    if (check.status !== undefined && check.status !== 'evaluated' && check.status !== 'skipped') return 1;
    if (check.status === 'failed') return 1;
  }
  for (const key of Object.keys(report.checks)) {
    if (!SAMPLE_GATE_CHECK_IDS.includes(key)) return 1;
  }
  if (!Array.isArray(report.failedChecks) || report.failedChecks.length > 0) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Orchestration (runSampleGate) + CLI
// ---------------------------------------------------------------------------

function wrapUsage(err) {
  if (err instanceof UsageConfigError) return err;
  return new UsageConfigError(err && err.message ? err.message : String(err));
}

/**
 * M1412: validate golden pixel-gate path options for runSampleGate (exit-2
 * usage refusal before any capture/output work). Returns
 * `{ requested, checkpointGoldens, goldenPath, pixelTol }`.
 */
function resolveGoldenGateOptions(opts) {
  const rawCheckpoints = opts.checkpointGoldens;
  const rawGolden = opts.goldenPath !== undefined ? opts.goldenPath : opts.golden;
  const rawTol = opts.pixelTol !== undefined ? opts.pixelTol : opts.pixelTolerance;
  const norm = normalizeCheckpointGoldens(rawCheckpoints);
  if (norm.problems.length > 0) {
    throw new UsageConfigError(`invalid checkpoint golden options: ${norm.problems.join('; ')}`);
  }
  let goldenPath = null;
  if (rawGolden !== undefined && rawGolden !== null) {
    if (typeof rawGolden !== 'string' || rawGolden.trim() === '') {
      throw new UsageConfigError(`--golden / goldenPath must be a non-blank string, got ${describeValue(rawGolden)}`);
    }
    goldenPath = rawGolden.trim();
  }
  let pixelTol = null;
  if (rawTol !== undefined && rawTol !== null) {
    if (typeof rawTol === 'boolean') {
      throw new UsageConfigError(`--pixel-tol must be a finite number >= 0, got ${describeValue(rawTol)}`);
    }
    const n = typeof rawTol === 'number' ? rawTol
      : (typeof rawTol === 'string' && rawTol.trim() !== '' ? Number(rawTol) : Number.NaN);
    if (!Number.isFinite(n) || n < 0) {
      throw new UsageConfigError(`--pixel-tol must be a finite number >= 0, got ${describeValue(rawTol)}`);
    }
    pixelTol = n;
  }
  return {
    requested: norm.checkpoints.length > 0 || goldenPath !== null,
    checkpointGoldens: norm.checkpoints,
    goldenPath,
    pixelTol,
  };
}

function goldenGateInput(goldenGate) {
  if (!goldenGate.requested) return {};
  return {
    checkpointGoldens: goldenGate.checkpointGoldens,
    ...(goldenGate.goldenPath !== null ? { goldenPath: goldenGate.goldenPath } : {}),
    ...(goldenGate.pixelTol !== null ? { pixelTol: goldenGate.pixelTol } : {}),
  };
}

function describePixelGateFailures(pixel) {
  if (!pixel) return ['pixel gate not evaluated (fail-closed)'];
  if (pixel.pass === true) return [];
  const failed = [...pixel.checkpoints, ...(pixel.final ? [pixel.final] : [])].filter((e) => e && e.pass !== true);
  const details = failed.map((e) => {
    const label = e.name === null || e.name === undefined ? 'checkpoint' : e.name;
    if (e.missing === true) return `${label}: missing`;
    if (e.error) return `${label}: ${e.error}`;
    return `${label}: diffRatioPct ${e.diffRatioPct}% > tolerance ${pixel.tolerance}%`;
  }).slice(0, 4);
  const top = Array.isArray(pixel.errors) ? pixel.errors : [];
  const all = [...details, ...top];
  return all.length > 0 ? all : ['pixel.pass !== true'];
}

function requirePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isInteger(n) || n <= 0) {
    throw new UsageConfigError(`${label} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requireNonNegativeInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isInteger(n) || n < 0) {
    throw new UsageConfigError(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requirePositiveNumber(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n <= 0) {
    throw new UsageConfigError(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requireNonNegativeNumber(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0) {
    throw new UsageConfigError(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Validate CLI threshold options fail-closed (exit-2 class) before any
 * capture starts: known keys only, finite numbers >= 0, hotspot budget a
 * non-negative integer. Returns the merged options thresholds.
 */
function validateCliThresholdOptions(opts) {
  const merged = {};
  const sources = [opts.thresholds, opts.pixelThresholds];
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    if (!isPlainObjectLike(source)) {
      throw new UsageConfigError(`thresholds must be a plain object, got ${JSON.stringify(source)}`);
    }
    for (const key of Object.keys(source)) {
      if (!THRESHOLD_KEYS.includes(key)) {
        throw new UsageConfigError(`unknown threshold key: ${key}`);
      }
      merged[key] = source[key];
    }
  }
  for (const key of Object.keys(merged)) {
    const label = key;
    if (key === 'maxHotspotTiles') {
      requireNonNegativeInt(merged[key], undefined, label);
    } else if (key === 'tolerance') {
      parseToleranceOption(merged[key]);
    } else {
      requireNonNegativeNumber(merged[key], undefined, label);
    }
  }
  return merged;
}

function parseToleranceOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0 || n > 255) {
    throw new UsageConfigError(`tolerance must be a finite number in [0, 255], got ${raw}`);
  }
  return n;
}

/**
 * Default output directory: `<audit>/out/air-sample-gate/<game>`
 * (or `options.outRoot` + `air-sample-gate/<game>`).
 */
export function defaultSampleGateOutDir(options = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  const root = opts.outRoot
    ? path.resolve(String(opts.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-sample-gate');
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  return path.join(root, gameId);
}

function optionalPathOption(opts, key, label) {
  const raw = opts[key];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new UsageConfigError(`${label} must be a non-blank string, got ${describeValue(raw)}`);
  }
  return raw;
}

/**
 * Validate the offline-mode trio (`originalPath`, `airPath`,
 * `sampleReportPath`). Each must be undefined/null or a non-blank string;
 * anything else throws `UsageConfigError` (exit-2 class). Returns the single
 * shared offline predicate used by both `runSampleGate` and
 * `assertSampleGatePathsAllowed`, so a non-string path can never flip one
 * into offline mode and bypass the output guards in the other.
 */
function resolveOfflineInputs(options) {
  const opts = isPlainObjectLike(options) ? options : {};
  const originalPath = optionalPathOption(opts, 'originalPath', '--original / originalPath');
  const airPath = optionalPathOption(opts, 'airPath', '--air / airPath');
  const sampleReportPath = optionalPathOption(opts, 'sampleReportPath', '--sample-report / sampleReportPath');
  const provided = [originalPath, airPath, sampleReportPath].filter((v) => v !== null).length;
  return { originalPath, airPath, sampleReportPath, provided, offline: provided === 3 };
}

/**
 * Resolve all sample-gate output paths. Defaults live under `outDir`
 * (default `<audit>/out/air-sample-gate/<game>/`, aliases: `options.outDir`,
 * `--out-dir`, positional first argument). `sampleRunnerReportPath` is where
 * the AIR sample runner writes its report in capture mode: the explicit
 * `options.airRunnerReportPath` when given, else the runner's default
 * `<audit>/out/air-sample-runner/<game>/report.json`. Every path option must
 * be undefined/null or a non-blank string (else `UsageConfigError`).
 */
export function resolveSampleGateOutputPaths(options = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const explicitOutDir = optionalPathOption(opts, 'outDir', '--out-dir / outDir');
  let aliasOutDir = null;
  if (!explicitOutDir && Array.isArray(opts.positional) && opts.positional.length > 0) {
    aliasOutDir = optionalPathOption({ positionalOutDir: opts.positional[0] }, 'positionalOutDir', 'positional out dir');
  }
  const outDir = path.resolve(explicitOutDir || aliasOutDir || defaultSampleGateOutDir({ ...opts, gameId }));
  const reportPath = path.resolve(optionalPathOption(opts, 'reportPath', '--report / reportPath') || path.join(outDir, 'report.json'));
  const originalOutPath = path.resolve(optionalPathOption(opts, 'originalOutPath', '--original-out / originalOutPath') || path.join(outDir, 'original.png'));
  const airOutPath = path.resolve(optionalPathOption(opts, 'airOutPath', '--air-out / airOutPath') || path.join(outDir, 'air.png'));
  const explicitRunnerReportPath = optionalPathOption(opts, 'airRunnerReportPath', '--air-runner-report / airRunnerReportPath');
  const sampleRunnerReportPath = explicitRunnerReportPath
    ? path.resolve(explicitRunnerReportPath)
    : path.join(path.resolve(AUDIT_ROOT, 'out', 'air-sample-runner'), gameId, 'report.json');
  return {
    outDir,
    reportPath,
    originalOutPath,
    airOutPath,
    airRunnerReportPath: explicitRunnerReportPath ? path.resolve(explicitRunnerReportPath) : null,
    sampleRunnerReportPath,
  };
}

function canonicalGuardKey(targetPath) {
  return canonicalizePathForGuardNative(targetPath).toLowerCase();
}

function existingFileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile() || st.ino === 0n) return null;
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function sameExistingFile(a, b) {
  const idA = existingFileIdentity(a);
  if (!idA) return false;
  return idA === existingFileIdentity(b);
}

/**
 * Guard every sample-gate output path before any capture starts. Throws
 * `UsageConfigError` (the exit-2 refusal class) on `reports/` (any case),
 * non-`out/` paths, malformed path options, or protected inputs. Also refuses
 * duplicate/colliding output targets (canonical, case-insensitive, or two
 * existing files sharing one inode via hardlink) and any output target
 * aliasing an input file (`--original`, `--air`, `--sample-report`) by path,
 * symlink/junction, 8.3 short name, case variant, or hardlink. In capture
 * mode the runner's report path and both screenshot outputs are guarded
 * targets too; an explicit `airRunnerReportPath` is guarded in every mode.
 */
export function assertSampleGatePathsAllowed(options = {}, outPaths = null) {
  const opts = isPlainObjectLike(options) ? options : {};
  const offlineInputs = resolveOfflineInputs(opts);
  const paths = outPaths || resolveSampleGateOutputPaths(opts);
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const guardOptions = { gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
  const offline = offlineInputs.offline;
  const targetEntries = [['report', paths.reportPath]];
  if (!offline) {
    targetEntries.push(
      ['original-out', paths.originalOutPath],
      ['air-out', paths.airOutPath],
      ['air-runner-report', paths.sampleRunnerReportPath],
    );
    if (typeof paths.airRunnerReportPath === 'string' && paths.airRunnerReportPath.trim() !== ''
      && canonicalGuardKey(paths.airRunnerReportPath) !== canonicalGuardKey(paths.sampleRunnerReportPath)) {
      targetEntries.push(['air-runner-report-explicit', paths.airRunnerReportPath]);
    }
  } else {
    const explicitRunner = optionalPathOption(opts, 'airRunnerReportPath', '--air-runner-report / airRunnerReportPath');
    const runnerPath = explicitRunner || (typeof paths.airRunnerReportPath === 'string' && paths.airRunnerReportPath.trim() !== ''
      ? paths.airRunnerReportPath : null);
    if (runnerPath) targetEntries.push(['air-runner-report', runnerPath]);
  }
  for (const [, target] of targetEntries) {
    try {
      assertVisualDiffPathAllowed(target, guardOptions);
    } catch (err) {
      if (err instanceof UsageConfigError) throw err;
      throw new UsageConfigError(errorMessage(err));
    }
  }
  const seenTargets = new Map();
  const targetList = [];
  for (const [name, target] of targetEntries) {
    const key = canonicalGuardKey(target);
    if (seenTargets.has(key)) {
      const prior = seenTargets.get(key);
      throw new UsageConfigError(`refusing to write colliding output paths: ${name} (${target}) collides with ${prior.name} (${prior.target})`);
    }
    seenTargets.set(key, { name, target });
    targetList.push({ name, target });
  }
  for (let i = 0; i < targetList.length; i += 1) {
    for (let j = i + 1; j < targetList.length; j += 1) {
      if (sameExistingFile(targetList[i].target, targetList[j].target)) {
        throw new UsageConfigError(`refusing to write colliding output paths: ${targetList[j].name} (${targetList[j].target}) is the same file as ${targetList[i].name} (${targetList[i].target})`);
      }
    }
  }
  const inputs = [];
  if (offlineInputs.originalPath !== null) {
    inputs.push({ name: '--original', path: path.resolve(offlineInputs.originalPath) });
  }
  if (offlineInputs.airPath !== null) {
    inputs.push({ name: '--air', path: path.resolve(offlineInputs.airPath) });
  }
  if (offlineInputs.sampleReportPath !== null) {
    inputs.push({ name: '--sample-report', path: path.resolve(offlineInputs.sampleReportPath) });
  }
  // M1412: golden reference PNGs are read-only inputs and never valid outputs.
  try {
    const goldenNorm = normalizeCheckpointGoldens(opts.checkpointGoldens);
    for (const entry of goldenNorm.checkpoints) {
      inputs.push({ name: `--checkpoint-golden ${entry.name}`, path: path.resolve(entry.golden) });
    }
    const rawGoldenPath = opts.goldenPath !== undefined ? opts.goldenPath : opts.golden;
    if (typeof rawGoldenPath === 'string' && rawGoldenPath.trim() !== '') {
      inputs.push({ name: '--golden', path: path.resolve(rawGoldenPath.trim()) });
    }
  } catch {
    // Malformed golden options are validated as usage errors in runSampleGate.
  }
  for (const input of inputs) {
    const inputKey = canonicalGuardKey(input.path);
    for (const [, targetPath] of targetEntries) {
      if (canonicalGuardKey(targetPath) === inputKey) {
        throw new UsageConfigError(`refusing to overwrite input-protected path: ${targetPath} (matches input ${input.name} ${input.path})`);
      }
      if (sameExistingFile(targetPath, input.path)) {
        throw new UsageConfigError(`refusing to overwrite input-protected path: ${targetPath} (same file as input ${input.name} ${input.path})`);
      }
    }
  }
  return paths;
}

/**
 * Parse sample-gate CLI args. Supports `--flag value` and `--flag=value`.
 * Unknown `--*` flags and missing values throw (exit-2 class).
 */
export function parseSampleGateArgs(argv = process.argv.slice(2)) {
  const options = { thresholds: {} };
  const positional = [];
  let hasThresholds = false;
  let sawReportPath = false;
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const BOOLEAN_FLAGS = new Set([
      '--require-visual', '--keep-profile', '--ignore-browser-locks', '--system-fonts', '--help', '-h',
    ]);
    if (BOOLEAN_FLAGS.has(arg) && inline !== undefined) {
      throw new Error(`${arg} is a boolean flag and does not take a value`);
    }
    const consume = () => {
      if (inline !== undefined && inline !== '') return inline;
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
    const consumeToleranceNumber = () => {
      const raw = consume();
      if (String(raw).trim() === '') throw new Error(`threshold tolerance must be a finite number in [0, 255], got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 255) throw new Error(`threshold tolerance must be a finite number in [0, 255], got ${JSON.stringify(raw)}`);
      return n;
    };
    const setThreshold = (key) => {
      options.thresholds[key] = key === 'maxHotspotTiles'
        ? consumeNonNegativeIntNumber('threshold maxHotspotTiles')
        : consumeThresholdNumber(`threshold ${key}`);
      hasThresholds = true;
    };
    switch (arg) {
      case '--game': options.gameId = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--url': options.url = consume(); break;
      case '--chrome': options.chromePath = consume(); break;
      case '--original': options.originalPath = consume(); break;
      case '--air': options.airPath = consume(); break;
      case '--sample-report': options.sampleReportPath = consume(); break;
      case '--air-runner-report': options.airRunnerReportPath = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--out':
        if (sawReportPath) throw new Error('--out and --report are mutually exclusive; pass only one');
        sawReportPath = true;
        options.reportPath = consume(); break;
      case '--report':
        if (sawReportPath) throw new Error('--out and --report are mutually exclusive; pass only one');
        sawReportPath = true;
        options.reportPath = consume(); break;
      case '--original-out': options.originalOutPath = consume(); break;
      case '--air-out': options.airOutPath = consume(); break;
      case '--width': options.width = consumePositiveIntNumber('width'); break;
      case '--height': options.height = consumePositiveIntNumber('height'); break;
      case '--dpr': options.dpr = consumeNumber(); break;
      case '--tolerance': options.tolerance = consumeToleranceNumber(); break;
      case '--tile-size': options.tileSize = consumePositiveIntNumber('tileSize'); break;
      case '--top-regions': options.topRegions = consumeNonNegativeIntNumber('topRegions'); break;
      case '--timeout-ms': options.timeoutMs = consumePositiveIntNumber('timeoutMs'); break;
      case '--settle-ms': options.settleMs = consumeNonNegativeIntNumber('settleMs'); break;
      case '--min-frames': options.minFrames = consumePositiveIntNumber('minFrames'); break;
      case '--max-diff-pixels': setThreshold('maxDiffPixels'); break;
      case '--max-diff-ratio': setThreshold('maxDiffRatio'); break;
      case '--max-channel-diff': setThreshold('maxChannelDiff'); break;
      case '--max-ink-mass': setThreshold('maxInkMass'); break;
      case '--max-hotspot-tiles': setThreshold('maxHotspotTiles'); break;
      case '--checkpoint-golden': {
        // M1412: repeatable golden PNG for a named runner checkpoint.
        const parsed = parseCheckpointGoldenArg(consume());
        if (!Array.isArray(options.checkpointGoldens)) options.checkpointGoldens = [];
        if (options.checkpointGoldens.some((g) => g.name === parsed.name)) {
          throw new Error(`duplicate --checkpoint-golden checkpoint name ${JSON.stringify(parsed.name)}`);
        }
        options.checkpointGoldens.push(parsed);
        break;
      }
      case '--golden': {
        const rawGolden = consume();
        if (String(rawGolden).trim() === '') throw new Error('--golden must be a non-blank PNG path');
        options.goldenPath = String(rawGolden);
        break;
      }
      case '--pixel-tol': options.pixelTol = parsePixelTolArg(consume()); break;
      case '--require-visual': options.requireVisual = true; break;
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
  if (!hasThresholds) delete options.thresholds;
  if (positional.length > 1) {
    throw new Error(`expected at most one positional <out-dir>, got ${positional.length}`);
  }
  if (positional.length > 0) options.positional = positional;
  if (options.positional && options.positional.length > 0 && options.outDir) {
    throw new Error('positional outDir and --out-dir both given; pass only one');
  }
  return options;
}

export function formatSampleGateHelp() {
  return [
    'Usage: node tools/air-gate/sample-gate.mjs [options]',
    '  --game <id>              Game id (default: brick-breaker)',
    '  --game-dir <dir>         Explicit game site directory',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --url <url>              Explicit original page URL (overrides --game serving)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --original <png>         Existing original screenshot (offline mode; pair with --air and --sample-report)',
    '  --air <png>              Existing AIR screenshot (offline mode)',
    '  --sample-report <json>   Existing air-sample-runner/1 report JSON (offline mode)',
    '  --air-runner-report <f>  Where the sample runner writes its report in capture mode (default: out/air-sample-runner/<game>/report.json)',
    '  --out-dir <dir>          Output directory inside an out/ directory (default: out/air-sample-gate/<game>; reports/ and non-out paths refused)',
    '  <out-dir>                Positional alias for --out-dir (refused when --out-dir is also given or multiple positionals given)',
    '  --report/--out <file>    Gate report JSON path (default: <out-dir>/report.json; --report and --out are mutually exclusive)',
    '  --original-out <file>    Original screenshot output in capture mode (default: <out-dir>/original.png)',
    '  --air-out <file>         AIR screenshot output in capture mode (default: <out-dir>/air.png)',
    '  --width <px>             Viewport width (default: 1000)',
    '  --height <px>            Viewport height (default: 900)',
    '  --dpr <n>                Device pixel ratio (default: 1)',
    '  --tolerance <n>          Per-channel tolerance in [0, 255] (default: 0)',
    '  --tile-size <px>         Hotspot tile size (default: 128)',
    '  --top-regions <n>        Number of top diff regions kept (default: 8)',
    '  --max-diff-pixels <n>    Visual threshold: max differing pixels (default: 0)',
    '  --max-diff-ratio <n>     Visual threshold: max diff ratio (default: 0)',
    '  --max-channel-diff <n>   Visual threshold: max channel delta (default: 0)',
    '  --max-ink-mass <n>       Visual threshold: max ink mass (default: 0)',
    '  --max-hotspot-tiles <n>  Visual threshold: max tiles with any diff (default: 0)',
    '  --require-visual         Fail closed when no visual diff evidence is available',
    '  --checkpoint-golden <name>=<png> Repeatable golden PNG for a named screenshot checkpoint (M1412; forwarded to the runner in capture mode and enforced against report.pixel / recomputed in offline mode)',
    '  --golden <png>           Golden PNG for the final AIR screenshot (M1412; requires report.pixel.final pass)',
    '  --pixel-tol <number>     Max allowed diff percentage for golden comparisons (M1412; default: 24)',
    '  --timeout-ms <ms>        Capture budget (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait for the original capture (default: 1500)',
    '  --min-frames <n>         AIR sample minimum frames (default: 3)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team/lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts for the AIR sample (font-metric parity)',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts',
    'Exit codes: 0 = gate passed, 1 = FAIL (fail-closed, report still written), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

function readInputPng(filePath, label) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new UsageConfigError(`${label} input unreadable: ${errorMessage(err)}`);
  }
  return new Uint8Array(bytes);
}

function readInputJson(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new UsageConfigError(`${label} input unreadable: ${errorMessage(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new UsageConfigError(`${label} input is not valid JSON: ${errorMessage(err)}`);
  }
  return parsed;
}

function writeFileGuarded(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, data);
}

const UPSTREAM_GUARD_RE = /refusing to write|refusing to overwrite|gameId must match|game id must match|report path is required|outside an out\/|under reports\//;

function rethrowIfUsageGuardError(err) {
  if (err instanceof UsageConfigError) throw err;
  if (err && typeof err.message === 'string' && UPSTREAM_GUARD_RE.test(err.message)) {
    throw new UsageConfigError(err.message);
  }
}

/**
 * Full sample-gate orchestration. Returns
 * `{ report, exitCode, outPaths, originalBytes, airBytes }` where `exitCode`
 * comes from `exitCodeForSampleGateReport(report)`.
 *
 * Capture mode (default): captures the original page via headless Chrome
 * and runs the AIR sample runner, then evaluates the combined gate and
 * writes `original.png` / `air.png` (only on successful captures) plus the
 * gate `report.json`. Offline mode (`--original` + `--air` +
 * `--sample-report` together): diffs the existing PNGs against the existing
 * runner report and writes only the gate report; inputs are never modified.
 * In offline mode an omitted `gameId` is NOT defaulted for evaluation — the
 * sample report's own `gameId` governs (the default `brick-breaker` is only
 * used for the default output directory name).
 *
 * Throws `UsageConfigError` (exit-2 class) only on usage/config refusal
 * before anything is written: invalid gameId or numeric options, non-string
 * or blank path options, refused/colliding/hardlinked output paths, input
 * aliasing, incomplete offline trio, unreadable offline inputs, or upstream
 * path-guard errors thrown during capture setup. Capture or gate failures
 * (including capture drivers that throw, evaluate failures, or screenshot/
 * report write failures) fail closed into the report with `exitCode` 1 and
 * the report written whenever its path is writable.
 * `deps.captureOriginalFn` / `deps.captureAirFn` are injectable for hermetic
 * tests (no Chrome launched); a non-object `deps` is treated as `{}`.
 */
export async function runSampleGate(options = {}, deps = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  const d = isPlainObjectLike(deps) ? deps : {};
  let requestedGameId = null;
  try {
    requestedGameId = opts.gameId ? validateGameId(String(opts.gameId)) : null;
  } catch (err) {
    throw wrapUsage(err);
  }
  const gameId = requestedGameId || 'brick-breaker';
  const width = requirePositiveInt(opts.width, DEFAULT_VIEWPORT.width, 'width');
  const height = requirePositiveInt(opts.height, DEFAULT_VIEWPORT.height, 'height');
  const dpr = requirePositiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr, 'dpr');
  const tolerance = parseToleranceOption(opts.tolerance);
  const tileSize = opts.tileSize === undefined || opts.tileSize === null
    ? undefined
    : requirePositiveInt(opts.tileSize, undefined, 'tileSize');
  const topRegions = opts.topRegions === undefined || opts.topRegions === null
    ? undefined
    : requireNonNegativeInt(opts.topRegions, undefined, 'topRegions');
  const timeoutMs = opts.timeoutMs === undefined || opts.timeoutMs === null
    ? undefined
    : requirePositiveInt(opts.timeoutMs, undefined, 'timeoutMs');
  const settleMs = opts.settleMs === undefined || opts.settleMs === null
    ? undefined
    : requireNonNegativeInt(opts.settleMs, undefined, 'settleMs');
  const minFrames = opts.minFrames === undefined || opts.minFrames === null
    ? undefined
    : requirePositiveInt(opts.minFrames, undefined, 'minFrames');
  const cliThresholds = validateCliThresholdOptions(opts);
  const goldenGate = resolveGoldenGateOptions(opts);

  const offlineInputs = resolveOfflineInputs(opts);
  const offline = offlineInputs.offline;
  if (offlineInputs.provided > 0 && !offline) {
    throw new UsageConfigError('--original, --air and --sample-report must be given together (offline mode) or all omitted (capture mode)');
  }

  let outPaths;
  try {
    outPaths = resolveSampleGateOutputPaths({ ...opts, gameId });
    assertSampleGatePathsAllowed({ ...opts, gameId }, outPaths);
  } catch (err) {
    throw wrapUsage(err);
  }

  const requestedViewport = { width, height, dpr };
  const evalOptions = {
    thresholds: Object.keys(cliThresholds).length > 0 ? cliThresholds : undefined,
    tolerance,
    tileSize,
    topRegions,
    requireVisual: opts.requireVisual === true,
    requestedViewport: offline ? null : requestedViewport,
  };

  if (offline) {
    const originalBytes = readInputPng(offlineInputs.originalPath, 'original');
    const airBytes = readInputPng(offlineInputs.airPath, 'air');
    const sampleReport = readInputJson(offlineInputs.sampleReportPath, 'sample report');
    // M1412: golden path callers get an independent recomputation in addition
    // to the report.pixel block checks inside evaluateSampleGate.
    const offlineExtraReasons = [];
    if (goldenGate.requested) {
      const recomputed = evaluateSamplePixelGate({
        checkpoints: sampleReport && Array.isArray(sampleReport.checkpoints) ? sampleReport.checkpoints : null,
        checkpointGoldens: goldenGate.checkpointGoldens,
        goldenPath: goldenGate.goldenPath,
        screenshotBytes: airBytes,
        screenshotPath: path.resolve(offlineInputs.airPath),
        outDir: path.dirname(path.resolve(offlineInputs.sampleReportPath)),
        tolerance: goldenGate.pixelTol !== null ? goldenGate.pixelTol : DEFAULT_PIXEL_TOLERANCE,
      });
      for (const reason of describePixelGateFailures(recomputed)) {
        offlineExtraReasons.push(`pixel gate recomputation failed: ${reason}`);
      }
    }
    const report = evaluateSampleGate({
      gameId: requestedGameId,
      sampleReport,
      originalBytes,
      airBytes,
      ...goldenGateInput(goldenGate),
      ...(offlineExtraReasons.length > 0 ? { extraReasons: offlineExtraReasons } : {}),
    }, evalOptions);
    try {
      writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
    } catch (err) {
      rethrowIfUsageGuardError(err);
      throw err;
    }
    return { report, exitCode: exitCodeForSampleGateReport(report), outPaths, originalBytes, airBytes };
  }

  // Remove stale screenshot outputs from an earlier run in a reused outDir
  // (after guards), so a failed re-run never leaves stale PNGs beside the
  // new fail-closed report.
  for (const stalePath of [outPaths.originalOutPath, outPaths.airOutPath]) {
    try {
      fs.rmSync(stalePath, { force: true });
    } catch {
      // Best-effort stale cleanup.
    }
  }

  const extraReasons = [];
  let originalBytes = null;
  let airBytes = null;
  let sampleReport = null;
  let sampleExitCode;

  const captureOriginalFn = d.captureOriginalFn || captureOriginalScreenshot;
  let capturedOriginal = null;
  try {
    capturedOriginal = await captureOriginalFn({
      gameId,
      gameDir: opts.gameDir,
      gamesRoot: opts.gamesRoot,
      url: opts.url,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs,
      settleMs,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
      consoleErrorAllowlist: opts.consoleErrorAllowlist,
    }, d);
  } catch (err) {
    rethrowIfUsageGuardError(err);
    extraReasons.push(`original capture error: ${errorMessage(err)}`);
  }
  if (capturedOriginal !== null) {
    try {
      const evaluatedOriginal = evaluateOriginalCapture(capturedOriginal, opts.consoleErrorAllowlist);
      if (evaluatedOriginal.problems.length > 0) {
        extraReasons.push(`original capture failed: ${evaluatedOriginal.problems.join('; ')}`);
      } else {
        originalBytes = evaluatedOriginal.bytes;
      }
    } catch (err) {
      extraReasons.push(`original capture evaluation failed: ${errorMessage(err)}`);
    }
  }

  const captureAirFn = d.captureAirFn || captureAirSampleScreenshot;
  let capturedAir = null;
  try {
    capturedAir = await captureAirFn({
      gameId,
      gameDir: opts.gameDir,
      gamesRoot: opts.gamesRoot,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs,
      minFrames,
      scriptErrors: opts.scriptErrors,
      systemFonts: opts.systemFonts === true,
      fontsDir: opts.fontsDir,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
      reportPath: outPaths.airRunnerReportPath || undefined,
      screenshotPath: outPaths.airOutPath,
      ...(goldenGate.requested ? {
        ...(goldenGate.checkpointGoldens.length > 0 ? { checkpointGoldens: goldenGate.checkpointGoldens } : {}),
        ...(goldenGate.goldenPath !== null ? { goldenPath: goldenGate.goldenPath } : {}),
        ...(goldenGate.pixelTol !== null ? { pixelTol: goldenGate.pixelTol } : {}),
      } : {}),
    }, d);
  } catch (err) {
    rethrowIfUsageGuardError(err);
    extraReasons.push(`air sample error: ${errorMessage(err)}`);
  }
  if (capturedAir !== null) {
    try {
      const evaluatedAir = evaluateAirCapture(capturedAir);
      sampleReport = isPlainObjectLike(capturedAir) && isPlainObjectLike(capturedAir.report) ? capturedAir.report : null;
      sampleExitCode = isPlainObjectLike(capturedAir) && typeof capturedAir.exitCode === 'number'
        ? capturedAir.exitCode
        : undefined;
      if (evaluatedAir.problems.length > 0) {
        extraReasons.push(`air sample failed: ${evaluatedAir.problems.join('; ')}`);
      } else {
        airBytes = evaluatedAir.bytes;
      }
    } catch (err) {
      extraReasons.push(`air sample evaluation failed: ${errorMessage(err)}`);
    }
  }

  // M1412: golden path callers get an independent recomputation over the
  // captured AIR bytes + checkpoint PNGs in addition to evaluateSampleGate's
  // report.pixel block checks.
  if (goldenGate.requested) {
    const recomputed = evaluateSamplePixelGate({
      checkpoints: sampleReport && Array.isArray(sampleReport.checkpoints) ? sampleReport.checkpoints : null,
      checkpointGoldens: goldenGate.checkpointGoldens,
      goldenPath: goldenGate.goldenPath,
      screenshotBytes: airBytes,
      screenshotPath: outPaths.airOutPath,
      outDir: path.dirname(path.resolve(outPaths.airRunnerReportPath || outPaths.sampleRunnerReportPath)),
      tolerance: goldenGate.pixelTol !== null ? goldenGate.pixelTol : DEFAULT_PIXEL_TOLERANCE,
    });
    for (const reason of describePixelGateFailures(recomputed)) {
      extraReasons.push(`pixel gate recomputation failed: ${reason}`);
    }
  }

  if (originalBytes && originalBytes.byteLength > 0) {
    try {
      writeFileGuarded(outPaths.originalOutPath, originalBytes);
    } catch (err) {
      rethrowIfUsageGuardError(err);
      extraReasons.push(`failed to write original screenshot: ${errorMessage(err)}`);
    }
  }
  if (airBytes && airBytes.byteLength > 0) {
    try {
      writeFileGuarded(outPaths.airOutPath, airBytes);
    } catch (err) {
      rethrowIfUsageGuardError(err);
      extraReasons.push(`failed to write air screenshot: ${errorMessage(err)}`);
    }
  }

  let report;
  try {
    report = evaluateSampleGate({
      gameId,
      sampleReport,
      sampleExitCode,
      originalBytes,
      airBytes,
      extraReasons,
      ...goldenGateInput(goldenGate),
    }, evalOptions);
  } catch (err) {
    report = evaluateSampleGate({
      gameId,
      sampleReport: null,
      extraReasons: [...extraReasons, `sample gate evaluation error: ${errorMessage(err)}`],
    }, evalOptions);
  }
  try {
    writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
  } catch (err) {
    rethrowIfUsageGuardError(err);
    throw err;
  }

  return {
    report,
    exitCode: exitCodeForSampleGateReport(report),
    outPaths,
    originalBytes,
    airBytes,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseSampleGateArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatSampleGateHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatSampleGateHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runSampleGate(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        schema: result.report.schema,
        gameId: result.report.gameId,
        thresholds: result.report.thresholds,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        visual: result.report.checks.visual.stats
          ? {
            diffPixels: result.report.checks.visual.stats.diffPixels,
            diffRatio: result.report.checks.visual.stats.diffRatio,
            maxChannelDiff: result.report.checks.visual.stats.maxChannelDiff,
            inkMass: result.report.checks.visual.stats.inkMass,
            hotspotTiles: result.report.checks.visual.hotspot.hotspotTiles,
          }
          : null,
        reportPath: result.outPaths.reportPath,
        originalPath: result.outPaths.originalOutPath,
        airPath: result.outPaths.airOutPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err instanceof UsageConfigError) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
