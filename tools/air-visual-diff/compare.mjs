/**
 * AIR visual-diff CLI orchestrator (M562).
 *
 * Compares the original game page (`games/<id>/site`) against the AIR1
 * rendered sample page, repeatably, in pure Node built-ins:
 *
 *   node tools/air-visual-diff/compare.mjs --game brick-breaker
 *     [--width W --height H --dpr N] [--tolerance N] [--tile-size N]
 *     [--top-regions N] [--diff-amplify N] [--hotspot-sheet-tiles N]
 *     [--triptych-out <file>] [--hotspot-sheet-out <file>]
 *     [--mask x,y,w,h]... [--no-air]
 *     [--original <png>] [--air <png>] [--out-dir <out/...>]
 *     [--timeout-ms N] [--chrome <path>] [--ignore-browser-locks]
 *     [--system-fonts] [--fonts-dir <dir>] [--game-dir <dir>] [--games-root <dir>]
 *     [--frozen-clock [<ms>]] [--advance-ms <ms>] [--virtual-step-ms <ms>]
 *
 * Modes:
 *   - `--original/--air <png>` (both): offline diff of existing screenshots.
 *   - `--no-air`: capture the original page only via headless Chrome CDP
 *     (M997 original-only mode: `report.mode === 'original-only'`, parity
 *     fields `null`, no fake `air.png`/`diff.png`/`triptych.png` — a capture
 *     smoke, never AIR parity evidence).
 *   - default: capture the original page screenshot, run the AIR sample
 *     runner (`tools/air-sample-runner/run-sample.mjs`) for the AIR
 *     screenshot, then diff. `--game-dir` (and `--games-root`) resolve one
 *     shared site directory for both arms; in a Tower worktree whose own
 *     `../games/<id>/site` is an empty submodule placeholder, the resolver
 *     locates the main checkout's `games/<id>/site` via git common-dir.
 *
 * Frozen clock (M939, opt-in): `--frozen-clock [<seedMs>]` (bare = seed 0)
 * drives BOTH arms on the same seed — the original capture injects the
 * virtual-clock init script before navigation (pinning `performance.now`,
 * `Date.now`, `new Date`, rAF timestamps and `setTimeout`/`setInterval` on
 * one timeline; game rAF and timers fire ONLY from the virtual pump, never
 * from host compositor rAF) and advances it deterministically
 * (`--advance-ms`, defaulting to `--settle-ms`, pumped in
 * `--virtual-step-ms` steps with exact remainder, plus a final
 * `__advanceVirtual(0)` rAF flush before screenshot). The AIR runner
 * receives `frozenClockMs` so `runSample` pins its boot clock at the same
 * seed (`--advance-ms`/`--virtual-step-ms` are original-arm pump controls
 * and are not forwarded to AIR; AIR's frozen driver steps per rendered
 * frame). `--advance-ms` or `--virtual-step-ms` given without
 * `--frozen-clock` imply seed 0 on BOTH arms so the arms never diverge on
 * whether frozen mode is enabled. Reports record the original arm's
 * resolved `{ seedMs, advanceMs, stepMs }` in `report.capture.original.frozenClock`
 * and the AIR seed in `report.capture.air.frozenClockMs`.
 * Disclosed limitations on the original arm: `Date` is a `FrozenDate`
 * wrapper over `RealDate` (proper prototype/statics, but pre-injection
 * cached `Date` identity differs), `performance.timeOrigin` is 0, and
 * microtasks drain on real microtask turns between CDP steps. Absent all
 * frozen flags both arms use the legacy live clocks unchanged.
 *
 * Fonts: `--system-fonts` (opt-in, forwarded to the sample runner) serves
 * local system fonts (`Segoe UI`, `Microsoft YaHei`, `Consolas`, etc.) so the
 * AIR sample gets correct Latin/CJK advances. Without it, default AIR sample
 * boot has no font manifest and CJK text advances can collapse/overlap.
 *
 * `report.pass` means the capture/diff pipeline completed cleanly (exit 0);
 * `report.summary.identical` (and `summary.diffPixels` / `diffRatio` /
 * `inkMass`) tells whether pixels actually matched. Reports always set
 * `windowValid: false` and `perfClaim: false`.
 *
 * Fail-closed capture policy: a comparison passes (`pass: true`, exit 0) only
 * when the original capture returned `ok: true` without timeout, uncaught page
 * errors or non-allowlisted console errors, and the AIR sample returned
 * `ok: true`, exit code 0, `report.pass === true` and a fresh screenshot.
 * Otherwise the report records the failure reasons (`pass: false`, exit 1)
 * and failing captures are never diffed or written as `original.png`/`air.png`.
 * Any pre-existing `<outDir>/original.png`, `air.png` and `diff.png` from an
 * earlier run are removed before capture (after guards and offline input
 * reads), so a failed re-run into a reused output directory can never leave
 * stale screenshots beside the new fail-closed report.
 *
 * Outputs (always under an `out/` directory; `reports/`, non-out paths and
 * protected inputs are refused fail-closed before any capture starts):
 *   `<outDir>/original.png`, `<outDir>/air.png`, `<outDir>/diff.png`,
 *   `<outDir>/report.json` (schema `air-visual-diff/1`), `<outDir>/report.html`.
 *   Additive M888 galleries (pure Node PNG encode, like the overlay):
 *   `<outDir>/triptych.png` (original | AIR | amplified diff x4) and
 *   `<outDir>/hotspots.png` (top-N hotspot tile crop contact sheet, written
 *   only when hotspot tiles exist). Their relative paths and digests are
 *   recorded in `report.images.triptych` / `report.images.hotspotSheet` and
 *   `report.artifacts` (backward-compatible additive fields).
 * The sample runner writes under `out/air-sample-runner/<game>/` by default;
 * `--air-out` redirects its screenshot. Output targets are canonicalized
 * (`realpath` through existing ancestors, case-insensitive) and must not
 * duplicate each other or alias any input screenshot (symlinks, junctions,
 * 8.3 short names, hardlinks). Capture slot/lock discipline matches air-demo
 * (one `.team/slots/` slot, rename release, never touches `chrome.lock`).
 *
 * Exit codes: 0 = comparison completed (`identical` in the report states
 * whether pixels matched), 1 = capture/diff FAIL (fail-closed, report still
 * written when possible), 2 = usage/config refusal (unknown args, invalid
 * numeric/mask options, refused/colliding output path, missing offline input
 * files; nothing written).
 *
 * In-process API: `runVisualDiffCompare(options, deps)` is injectable —
 * `deps.captureOriginalFn`, `deps.captureAirFn`, `deps.runSampleFn` — so
 * tests run hermetically with fake CDP/PNG fixtures and never launch Chrome.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureOriginalScreenshot,
  captureAirSampleScreenshot,
  assertVisualDiffPathAllowed,
  filterDisallowedConsoleErrors,
  canonicalizePathForGuardNative,
  resolveGameDirForVisualDiff,
  DEFAULT_VIEWPORT,
  parseFrozenClockSeed,
  parseFrozenAdvanceArg,
  parseVirtualStepArg,
  sanitizeFrozenClockOption,
  sanitizeOriginalStepsTimeoutMs,
  sanitizeOriginalStepSettleOption,
  loadOriginalStepsSource,
  FROZEN_CLOCK_DEFAULT_SEED_MS,
} from './capture.mjs';
import {
  normalizeImageInput,
  computeVisualDiff,
  buildDiffOverlayImage,
  buildTriptychImage,
  buildHotspotContactSheetImage,
  encodeImagePng,
  parseMaskRegions,
  DEFAULT_TILE_SIZE,
  DEFAULT_TOP_REGIONS,
  DEFAULT_DIFF_AMPLIFY,
  DEFAULT_HOTSPOT_SHEET_TILES,
} from './diff.mjs';
import {
  buildVisualDiffReport,
  buildVisualDiffHtmlReport,
  buildVisualDiffMarkdownReport,
  stableStringify,
  resolveVisualDiffThresholds,
} from './report.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const COMPARE_SCHEMA = 'air-visual-diff/1';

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

function wrapUsage(err) {
  if (err instanceof UsageConfigError) return err;
  return new UsageConfigError(err && err.message ? err.message : String(err));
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

function parseFrozenAdvanceOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  try {
    return parseFrozenAdvanceArg(raw, 'advanceMs');
  } catch (err) {
    throw wrapUsage(err);
  }
}

function parseVirtualStepOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  try {
    return parseVirtualStepArg(raw, 'virtualStepMs');
  } catch (err) {
    throw wrapUsage(err);
  }
}

function parseToleranceOption(raw) {
  if (raw === undefined || raw === null) return 0;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0 || n > 255) {
    throw new UsageConfigError(`tolerance must be a finite number in [0, 255], got ${raw}`);
  }
  return n;
}

function parseAmplifyOption(raw) {
  if (raw === undefined || raw === null) return DEFAULT_DIFF_AMPLIFY;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n <= 0) {
    throw new UsageConfigError(`diffAmplify must be a finite number > 0, got ${raw}`);
  }
  return n;
}

function parseMaskOption(raw) {
  try {
    return parseMaskRegions(raw);
  } catch (err) {
    throw wrapUsage(err);
  }
}

/**
 * Default output directory: `<audit>/out/air-visual-diff/<game>`.
 */
export function defaultCompareOutDir(options = {}) {
  const root = options && options.outRoot
    ? path.resolve(String(options.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-visual-diff');
  const gameId = options && options.gameId ? validateGameId(String(options.gameId)) : 'brick-breaker';
  return path.join(root, gameId);
}

/**
 * Resolve all compare output paths. Defaults live under `outDir`
 * (default `<audit>/out/air-visual-diff/<game>/`). Aliases: `options.outDir`,
 * `--out-dir`, positional first argument, plus explicit per-file overrides
 * (`--report`, `--html`, `--original-out`, `--air-out`, `--diff-out`).
 * `sampleRunnerReportPath` is the report path the AIR sample runner writes:
 * `options.airRunnerReportPath` when given, else the runner's default
 * `<audit>/out/air-sample-runner/<game>/report.json` — included in the output
 * guard so it can never collide with or alias another output.
 */
export function resolveCompareOutputPaths(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const aliasOutDir = Array.isArray(opts.positional) && opts.positional.length > 0 && !opts.outDir
    ? opts.positional[0]
    : null;
  const outDir = path.resolve(opts.outDir || aliasOutDir || defaultCompareOutDir({ ...opts, gameId }));
  const reportPath = path.resolve(opts.reportPath || path.join(outDir, 'report.json'));
  const htmlPath = path.resolve(opts.htmlPath || path.join(outDir, 'report.html'));
  const markdownPath = path.resolve(opts.markdownPath || path.join(outDir, 'report.md'));
  const originalOutPath = path.resolve(opts.originalOutPath || path.join(outDir, 'original.png'));
  const airOutPath = path.resolve(opts.airOutPath || path.join(outDir, 'air.png'));
  const diffOutPath = path.resolve(opts.diffOutPath || path.join(outDir, 'diff.png'));
  const triptychOutPath = path.resolve(opts.triptychOutPath || path.join(outDir, 'triptych.png'));
  const hotspotSheetOutPath = path.resolve(opts.hotspotSheetOutPath || path.join(outDir, 'hotspots.png'));
  const sampleRunnerReportPath = opts.airRunnerReportPath
    ? path.resolve(opts.airRunnerReportPath)
    : path.join(path.resolve(AUDIT_ROOT, 'out', 'air-sample-runner'), gameId, 'report.json');
  return {
    outDir,
    reportPath,
    htmlPath,
    markdownPath,
    originalOutPath,
    airOutPath,
    diffOutPath,
    triptychOutPath,
    hotspotSheetOutPath,
    airRunnerReportPath: opts.airRunnerReportPath ? path.resolve(opts.airRunnerReportPath) : null,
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
 * Guard every compare output path before any capture starts. Throws on
 * `reports/` (any case), non-`out/` paths, or protected inputs — the
 * exit-2 refusal class. Also refuses:
 *   - duplicate/colliding output targets (canonical, case-insensitive), and
 *   - any output target that aliases an input screenshot (`--original`/`--air`)
 *     by path, symlink/junction, 8.3 short name, case variant, or hardlink.
 */
export function assertComparePathsAllowed(options = {}, outPaths = null) {
  const opts = isObjectLike(options) ? options : {};
  const paths = outPaths || resolveCompareOutputPaths(opts);
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const guardOptions = { gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
  const offline = typeof opts.originalPath === 'string' && opts.originalPath.trim() !== ''
    && typeof opts.airPath === 'string' && opts.airPath.trim() !== '';
  const targetEntries = [
    ['report', paths.reportPath],
    ['html', paths.htmlPath],
    ...(paths.markdownPath ? [['markdown', paths.markdownPath]] : []),
    ['original-out', paths.originalOutPath],
    ['air-out', paths.airOutPath],
    ['diff-out', paths.diffOutPath],
    ['triptych-out', paths.triptychOutPath],
    ['hotspot-sheet-out', paths.hotspotSheetOutPath],
  ];
  if (!offline && opts.noAir !== true) {
    targetEntries.push(['air-runner-report', paths.sampleRunnerReportPath]);
  }
  for (const [, target] of targetEntries) {
    assertVisualDiffPathAllowed(target, guardOptions);
  }

  const seenTargets = new Map();
  for (const [name, target] of targetEntries) {
    const key = canonicalGuardKey(target);
    if (seenTargets.has(key)) {
      const prior = seenTargets.get(key);
      throw new Error(`refusing to write colliding output paths: ${name} (${target}) collides with ${prior.name} (${prior.target})`);
    }
    seenTargets.set(key, { name, target });
  }

  const inputs = [];
  if (typeof opts.originalPath === 'string' && opts.originalPath.trim() !== '') {
    inputs.push({ name: '--original', path: path.resolve(opts.originalPath) });
  }
  if (typeof opts.airPath === 'string' && opts.airPath.trim() !== '') {
    inputs.push({ name: '--air', path: path.resolve(opts.airPath) });
  }
  for (const input of inputs) {
    const inputKey = canonicalGuardKey(input.path);
    for (const [, targetPath] of targetEntries) {
      if (canonicalGuardKey(targetPath) === inputKey) {
        throw new Error(`refusing to overwrite input-protected path: ${targetPath} (matches input screenshot ${input.name} ${input.path})`);
      }
      if (sameExistingFile(targetPath, input.path)) {
        throw new Error(`refusing to overwrite input-protected path: ${targetPath} (same file as input screenshot ${input.name} ${input.path})`);
      }
    }
  }
  return paths;
}

/**
 * Parse compare CLI args. Supports `--flag value` and `--flag=value`;
 * `--mask` is repeatable. The first positional is an alias for `--out-dir`
 * (giving both, or more than one positional, throws). Unknown `--*` flags
 * throw (exit-2 class).
 */
export function parseCompareArgs(argv = process.argv.slice(2)) {
  const options = { maskRegions: [] };
  const positional = [];
  let sawReportPath = false;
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
    const peekFrozenSeed = () => {
      // Bare `--frozen-clock` (no `=value`, next token absent or not
      // numeric) pins at the default seed 0; an explicit numeric
      // next-token is the seed (junk via `=` stays a usage error).
      if (inline !== undefined) return inline;
      const following = argv[i + 1];
      if (following === undefined) return null;
      if (String(following).trim() === '' || !Number.isFinite(Number(following))) return null;
      i += 1;
      return following;
    };
    switch (arg) {
      case '--game': options.gameId = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--url': options.url = consume(); break;
      case '--chrome': options.chromePath = consume(); break;
      case '--original': options.originalPath = consume(); break;
      case '--air': options.airPath = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--out':
        if (sawReportPath) throw new Error('--out and --report are mutually exclusive; pass only one');
        sawReportPath = true;
        options.reportPath = consume(); break;
      case '--report':
        if (sawReportPath) throw new Error('--out and --report are mutually exclusive; pass only one');
        sawReportPath = true;
        options.reportPath = consume(); break;
      case '--html': options.htmlPath = consume(); break;
      case '--markdown': options.markdownPath = consume(); break;
      case '--max-diff-pixels': (options.thresholds ??= {}).maxDiffPixels = consumeThresholdNumber('threshold maxDiffPixels'); break;
      case '--max-diff-ratio': (options.thresholds ??= {}).maxDiffRatio = consumeThresholdNumber('threshold maxDiffRatio'); break;
      case '--max-channel-diff': (options.thresholds ??= {}).maxChannelDiff = consumeThresholdNumber('threshold maxChannelDiff'); break;
      case '--max-ink-mass': (options.thresholds ??= {}).maxInkMass = consumeThresholdNumber('threshold maxInkMass'); break;
      case '--max-hotspot-tiles': (options.thresholds ??= {}).maxHotspotTiles = consumeNonNegativeIntNumber('threshold maxHotspotTiles'); break;
      case '--original-out': options.originalOutPath = consume(); break;
      case '--air-out': options.airOutPath = consume(); break;
      case '--diff-out': options.diffOutPath = consume(); break;
      case '--triptych-out': options.triptychOutPath = consume(); break;
      case '--hotspot-sheet-out': options.hotspotSheetOutPath = consume(); break;
      case '--diff-amplify': {
        const rawAmplify = consume();
        if (String(rawAmplify).trim() === '') throw new Error(`diffAmplify must be a finite number > 0, got ${JSON.stringify(rawAmplify)}`);
        const amplifyValue = Number(rawAmplify);
        if (!Number.isFinite(amplifyValue) || amplifyValue <= 0) throw new Error(`diffAmplify must be a finite number > 0, got ${JSON.stringify(rawAmplify)}`);
        options.diffAmplify = amplifyValue;
        break;
      }
      case '--hotspot-sheet-tiles': options.hotspotSheetTiles = consumeNonNegativeIntNumber('hotspotSheetTiles'); break;
      case '--width': options.width = consumePositiveIntNumber('width'); break;
      case '--height': options.height = consumePositiveIntNumber('height'); break;
      case '--dpr': options.dpr = consumeNumber(); break;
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
      case '--tile-size': options.tileSize = consumePositiveIntNumber('tileSize'); break;
      case '--top-regions': options.topRegions = consumeNonNegativeIntNumber('topRegions'); break;
      case '--timeout-ms': options.timeoutMs = consumePositiveIntNumber('timeoutMs'); break;
      case '--settle-ms': options.settleMs = consumeNonNegativeIntNumber('settleMs'); break;
      case '--min-frames': options.minFrames = consumePositiveIntNumber('minFrames'); break;
      case '--wait-for': options.waitForExpression = consume(); break;
      case '--steps-file': options.stepsFile = consume(); break;
      case '--steps-json': options.stepsJson = consume(); break;
      case '--steps-timeout-ms': options.stepsTimeoutMs = consumePositiveIntNumber('stepsTimeoutMs'); break;
      case '--step-screenshot-settle-ms': options.stepScreenshotSettleMs = consumeNonNegativeIntNumber('stepScreenshotSettleMs'); break;
      case '--label': options.label = consume(); break;
      case '--notes': options.notes = consume(); break;
      case '--mask': options.maskRegions.push(consume()); break;
      case '--no-air': options.noAir = true; break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = consume(); break;
      case '--frozen-clock': {
        const seedToken = peekFrozenSeed();
        options.frozenClockMs = seedToken === null ? FROZEN_CLOCK_DEFAULT_SEED_MS : parseFrozenClockSeed(seedToken);
        break;
      }
      case '--freeze-clock': options.frozenClockMs = FROZEN_CLOCK_DEFAULT_SEED_MS; break;
      case '--advance-ms': {
        const rawAdvance = consume();
        if (rawAdvance === '') throw new Error(`missing value for ${arg}`);
        options.advanceMs = parseFrozenAdvanceArg(rawAdvance, arg);
        break;
      }
      case '--virtual-step-ms': {
        const rawStep = consume();
        if (rawStep === '') throw new Error(`missing value for ${arg}`);
        options.virtualStepMs = parseVirtualStepArg(rawStep, arg);
        break;
      }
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
  if (options.positional && options.positional.length > 0) {
    if (options.outDir) {
      throw new Error('positional outDir and --out-dir both given; pass only one');
    }
    options.outDir = options.positional[0];
  }
  if (options.maskRegions.length === 0) delete options.maskRegions;
  return options;
}

export function formatCompareHelp() {
  return [
    'Usage: node tools/air-visual-diff/compare.mjs [options]',
    '  --game <id>              Game id (default: brick-breaker)',
    '  --game-dir <dir>         Explicit game site directory (used by BOTH original capture and AIR sample runner)',
    '  --games-root <dir>       Games root for --game resolution (default: AUDIT_GAMES_ROOT, <audit>/../games when populated, else main checkout games)',
    '  --url <url>              Explicit original page URL (overrides --game serving; AIR still uses --game/--game-dir)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --original <png>         Existing original screenshot (offline mode; pair with --air)',
    '  --air <png>              Existing AIR screenshot (offline mode; pair with --original)',
    '  --no-air                 Capture original only (capture smoke; original-only mode, parity fields null, no fake air/diff images)',
    '  --steps-file <file.json> Scripted steps JSON array executed on the original capture via real CDP input (M997; AIR runner step vocabulary; file wins over --steps-json)',
    '  --steps-json <json>      Scripted steps as an inline JSON array (M997; alternative to --steps-file)',
    '  --steps-timeout-ms <ms>  Overall scripted-steps wall budget (default: 120000)',
    '  --step-screenshot-settle-ms <ms> Wall settle before original step screenshots (M997; default: 50; clamped <=200 on the original arm)',
    '  --out-dir <dir>          Output directory inside an out/ directory (default: out/air-visual-diff/<game>; reports/ and non-out paths refused)',
    '  <out-dir>                Positional alias for --out-dir (refused when --out-dir is also given or multiple positionals given)',
    '  --report/--out <file>    Report JSON path (default: <out-dir>/report.json; --report and --out are mutually exclusive)',
    '  --html <file>            HTML report path (default: <out-dir>/report.html)',
    '  --markdown <file>        Markdown summary path (default: <out-dir>/report.md)',
    '  --max-diff-pixels <n>    Threshold: max differing pixels (default: 0 when thresholds given)',
    '  --max-diff-ratio <n>     Threshold: max diff ratio (default: 0 when thresholds given)',
    '  --max-channel-diff <n>   Threshold: max channel delta (default: 0 when thresholds given)',
    '  --max-ink-mass <n>       Threshold: max ink mass (default: 0 when thresholds given)',
    '  --max-hotspot-tiles <n>  Threshold: max hotspot tiles (default: 0 when thresholds given)',
    '  --original-out <file>    Original screenshot output (default: <out-dir>/original.png)',
    '  --air-out <file>         AIR screenshot output (default: <out-dir>/air.png)',
    '  --diff-out <file>        Diff overlay output (default: <out-dir>/diff.png)',
    '  --triptych-out <file>    Triptych gallery output: original | AIR | amplified diff (default: <out-dir>/triptych.png)',
    '  --hotspot-sheet-out <file> Hotspot tile crop contact sheet output (default: <out-dir>/hotspots.png; written only when hotspot tiles exist)',
    '  --diff-amplify <n>       Amplification for the triptych diff panel and hotspot blends (default: 4)',
    '  --hotspot-sheet-tiles <n> Max hotspot tiles on the contact sheet (default: 8; 0 disables the sheet)',
    '  --width <px>             Viewport width (default: 1000)',
    '  --height <px>            Viewport height (default: 900)',
    '  --dpr <n>                Device pixel ratio (default: 1)',
    '  --tolerance <n>          Per-channel tolerance in [0, 255] (default: 0)',
    '  --tile-size <px>         Hotspot tile size (default: 128)',
    '  --top-regions <n>        Number of top diff regions kept (default: 8)',
    '  --mask <x,y,w,h>         Masked region (repeatable; masked pixels excluded from diff counts)',
    '  Note: visual diff is a functional/pixel comparison only (report windowValid=false, perfClaim=false).',
    '  --timeout-ms <ms>        Capture budget (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait for the original capture (default: 1500)',
    '  --min-frames <n>         AIR sample minimum frames (default: 3)',
    '  --wait-for <js-expr>     Optional JS boolean expression polled after original load before screenshot',
    '  --label <text>           Label recorded in report.label',
    '  --notes <text>           Free-form notes recorded in report.notes',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team/lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts for the AIR sample (font-metric parity; default off, recommended on for CJK/UI text)',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts',
    '  --frozen-clock [<ms>]    Deterministic virtual clock pinned at <ms> for BOTH arms (default: 0 when bare; capped at 3600000)',
    '  --freeze-clock           Shorthand for --frozen-clock 0',
    '  --advance-ms <ms>        Virtual ms >= 0 to advance the original frozen clock before screenshot (default: --settle-ms value; implies --frozen-clock 0 on both arms when given without --frozen-clock)',
    '  --virtual-step-ms <ms>   Virtual step size > 0 for the original frozen-clock advance pump (default: 16; implies --frozen-clock 0 on both arms when given without --frozen-clock)',
    '  Frozen clock notes: --frozen-clock forwards the same seed to original init script AND AIR runSample; --advance-ms/--virtual-step-ms drive only the original virtual pump (AIR steps its frozen frame driver per frame). Original timers/rAF fire only in virtual pump steps (timeOrigin=0; microtasks drain on real turns between steps).',
    'Exit codes: 0 = comparison completed, 1 = FAIL (fail-closed), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

function readInputPng(filePath, label) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new UsageConfigError(`${label} input unreadable: ${err && err.message ? err.message : String(err)}`);
  }
  return new Uint8Array(bytes);
}

function writeFileGuarded(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, data);
}

function firstItemText(item) {
  if (item && typeof item === 'object') {
    const raw = item.text !== undefined ? item.text : (item.message !== undefined ? item.message : JSON.stringify(item));
    return String(raw);
  }
  return String(item);
}

/**
 * Evaluate an original-capture result fail-closed. Returns `problems` (empty
 * only when the capture is trustworthy), the usable `bytes` (null on any
 * failure so failing captures are never diffed or written), and the
 * `report.capture.original` metadata preserving page errors, console messages
 * and timeout evidence.
 */
export function evaluateOriginalCapture(captured, consoleErrorAllowlist) {
  const problems = [];
  const isObj = isObjectLike(captured);
  const pageErrors = isObj && Array.isArray(captured.pageErrors) ? captured.pageErrors : [];
  const consoleMessages = isObj && Array.isArray(captured.consoleMessages) ? captured.consoleMessages : [];
  const timedOut = isObj && captured.timedOut === true;
  if (!isObj) {
    problems.push('capture returned no result');
  } else {
    if (captured.ok !== true) {
      const msg = typeof captured.error === 'string' && captured.error.length > 0 ? captured.error : `ok !== true (${String(captured.ok)})`;
      problems.push(msg);
    }
    if (timedOut && !problems.some((p) => /timed out/i.test(p))) {
      problems.push('page load timed out waiting for load event');
    }
    if (pageErrors.length > 0 && !problems.some((p) => p.includes('page errors'))) {
      problems.push(`page errors (${pageErrors.length}): ${firstItemText(pageErrors[0]).slice(0, 200)}`);
    }
    const disallowed = filterDisallowedConsoleErrors(consoleMessages, consoleErrorAllowlist);
    if (disallowed.length > 0 && !problems.some((p) => p.includes('console errors'))) {
      problems.push(`console errors (${disallowed.length}): ${firstItemText(disallowed[0]).slice(0, 200)}`);
    }
    const hasBytes = captured.screenshotBytes instanceof Uint8Array && captured.screenshotBytes.byteLength > 0;
    if (captured.ok === true && !hasBytes) {
      problems.push('screenshot missing or empty (fail-closed)');
    }
  }
  const bytes = isObj
    && captured.ok === true
    && problems.length === 0
    && captured.screenshotBytes instanceof Uint8Array
    && captured.screenshotBytes.byteLength > 0
    ? captured.screenshotBytes
    : null;
  const meta = {
    ok: isObj && captured.ok === true && problems.length === 0,
    url: isObj ? (captured.url ?? null) : null,
    entryFile: isObj ? (captured.entryFile ?? null) : null,
    gameDir: isObj ? (captured.gameDir ?? null) : null,
    chromeVersion: isObj ? (captured.chromeVersion ?? null) : null,
    pageErrors,
    consoleMessages,
    timedOut,
    steps: isObj && Array.isArray(captured.steps) ? captured.steps : null,
    stepsResults: isObj && Array.isArray(captured.stepsResults) ? captured.stepsResults : (isObj && Array.isArray(captured.steps) ? captured.steps : null),
    stepsPass: isObj && captured.stepsPass === true ? true : (isObj && captured.stepsPass === false ? false : null),
    stepsTimedOut: isObj && captured.stepsTimedOut === true,
    stepScreenshots: isObj && Array.isArray(captured.stepScreenshots) ? captured.stepScreenshots : [],
    stepsSource: isObj && isObjectLike(captured.stepsSource) ? captured.stepsSource : null,
    ...(isObj && isObjectLike(captured.frozenClock) ? { frozenClock: captured.frozenClock } : {}),
    error: isObj && typeof captured.error === 'string' && captured.error.length > 0
      ? captured.error
      : (problems.length > 0 ? problems.join('; ') : null),
  };
  return { problems, bytes, meta };
}

/**
 * Evaluate an AIR sample capture result fail-closed. `ok` requires
 * `ok: true`, exit code 0, `report.pass === true`, and non-empty screenshot
 * bytes; failing runs never contribute bytes to the diff.
 */
export function evaluateAirCapture(airCaptured) {
  const problems = [];
  const isObj = isObjectLike(airCaptured);
  const report = isObj && isObjectLike(airCaptured.report) ? airCaptured.report : null;
  const samplePass = report ? report.pass === true : null;
  const exitCode = isObj && typeof airCaptured.exitCode === 'number' ? airCaptured.exitCode : 1;
  if (!isObj) {
    problems.push('capture returned no result');
  } else {
    if (airCaptured.error && typeof airCaptured.error === 'string') {
      problems.push(airCaptured.error);
    } else if (airCaptured.ok !== true) {
      problems.push(`capture not ok: ${airCaptured.ok}`);
    }
    if (exitCode !== 0) problems.push(`runner exit code ${exitCode}`);
    if (samplePass !== true) {
      problems.push('sample report pass !== true or report missing');
      const sampleReasons = report && Array.isArray(report.reasons)
        ? report.reasons.filter((r) => typeof r === 'string' && r.length > 0)
        : [];
      if (sampleReasons.length > 0) {
        problems.push(`sample reasons: ${sampleReasons.slice(0, 3).map((r) => r.slice(0, 200)).join(' | ')}`);
      }
    }
  }
  const bytes = isObj
    && airCaptured.ok === true
    && problems.length === 0
    && airCaptured.screenshotBytes instanceof Uint8Array
    && airCaptured.screenshotBytes.byteLength > 0
    ? airCaptured.screenshotBytes
    : null;
  if (isObj && airCaptured.ok === true && exitCode === 0 && samplePass === true && !bytes) {
    problems.push('screenshot missing or empty (fail-closed)');
  }
  const meta = {
    ok: isObj && airCaptured.ok === true && problems.length === 0,
    exitCode,
    reportPath: isObj ? (airCaptured.reportPath ?? null) : null,
    screenshotPath: isObj ? (airCaptured.screenshotPath ?? null) : null,
    samplePass,
    error: isObj && typeof airCaptured.error === 'string' && airCaptured.error.length > 0
      ? airCaptured.error
      : (problems.length > 0 ? problems.join('; ') : null),
    // Runner diagnostics survive the evaluator verbatim: a thrown runner
    // error reaches here via captureAirSampleScreenshot's `partial` (incl.
    // `stderrTail`, sample/probe/console evidence) and must stay inspectable
    // in the compare report instead of collapsing to the error string.
    ...(isObj && isObjectLike(airCaptured.partial) ? { partial: airCaptured.partial } : {}),
    ...(isObj && typeof airCaptured.stderrTail === 'string' ? { stderrTail: airCaptured.stderrTail } : {}),
  };
  return { problems, bytes, meta };
}

/**
 * Full compare orchestration. Returns
 * `{ report, html, exitCode, outPaths, originalBytes, airBytes, overlayBytes,
 * triptychBytes, hotspotSheetBytes, hotspotSheetTileCount,
 * sampleReport, sampleExitCode }` (additive M666 fields: the AIR runner
 * report/exit code, `null`/`undefined` in offline or `--no-air` mode, so
 * downstream gates can evaluate the full sample gate without re-reading;
 * additive M888 fields: the triptych / hotspot-sheet PNG bytes, `null` when
 * the diff or images are unavailable, plus the number of tiles shown on the
 * contact sheet).
 * Throws only on usage/config refusal (exit-2 class: unknown args aside —
 * refused/colliding output paths, input aliasing, missing/unreadable offline
 * inputs, invalid gameId, invalid numeric/mask/tolerance options), before
 * anything is written. Capture or diff failures fail closed into the report
 * (`pass=false`, `reasons`) with exitCode 1 and the report/HTML still written
 * whenever paths are allowed.
 *
 * `deps.captureOriginalFn` / `deps.captureAirFn` / `deps.runSampleFn` are
 * injectable for hermetic tests (fake CDP/PNG fixtures; no Chrome launched).
 */
export async function runVisualDiffCompare(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  let gameId;
  try {
    gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  } catch (err) {
    throw wrapUsage(err);
  }
  const width = requirePositiveInt(opts.width, DEFAULT_VIEWPORT.width, 'width');
  const height = requirePositiveInt(opts.height, DEFAULT_VIEWPORT.height, 'height');
  const dpr = requirePositiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr, 'dpr');
  const tolerance = parseToleranceOption(opts.tolerance);
  const diffAmplify = parseAmplifyOption(opts.diffAmplify);
  const hotspotSheetTiles = requireNonNegativeInt(opts.hotspotSheetTiles, DEFAULT_HOTSPOT_SHEET_TILES, 'hotspotSheetTiles');
  const tileSize = requirePositiveInt(opts.tileSize, DEFAULT_TILE_SIZE, 'tileSize');
  const topRegions = requireNonNegativeInt(opts.topRegions, DEFAULT_TOP_REGIONS, 'topRegions');
  const timeoutMs = opts.timeoutMs === undefined || opts.timeoutMs === null
    ? undefined
    : requirePositiveInt(opts.timeoutMs, undefined, 'timeoutMs');
  const settleMs = opts.settleMs === undefined || opts.settleMs === null
    ? undefined
    : requireNonNegativeInt(opts.settleMs, undefined, 'settleMs');
  const minFrames = opts.minFrames === undefined || opts.minFrames === null
    ? undefined
    : requirePositiveInt(opts.minFrames, undefined, 'minFrames');
  const advanceMs = parseFrozenAdvanceOption(opts.advanceMs);
  const virtualStepMs = parseVirtualStepOption(opts.virtualStepMs);
  let frozenClockMs;
  try {
    frozenClockMs = sanitizeFrozenClockOption(
      opts.frozenClockMs !== undefined ? opts.frozenClockMs : opts.frozenClock,
      'frozenClockMs',
    );
  } catch (err) {
    throw wrapUsage(err);
  }
  // --advance-ms / --virtual-step-ms without --frozen-clock imply seed 0 on
  // BOTH arms so the original never freezes while AIR stays on a live clock.
  if (frozenClockMs === null && (advanceMs !== undefined || virtualStepMs !== undefined)) {
    frozenClockMs = FROZEN_CLOCK_DEFAULT_SEED_MS;
  }
  // M997 scripted steps: validate the original-arm step options fail-closed
  // (usage class) BEFORE any capture; malformed steps JSON refuses here too
  // rather than half-running inside the original capture.
  let stepsTimeoutMs;
  let stepScreenshotSettleMs;
  try {
    stepsTimeoutMs = sanitizeOriginalStepsTimeoutMs(opts.stepsTimeoutMs);
    stepScreenshotSettleMs = sanitizeOriginalStepSettleOption(opts.stepScreenshotSettleMs);
    if (opts.stepsFile !== undefined || opts.stepsJson !== undefined || Array.isArray(opts.steps)) {
      loadOriginalStepsSource(opts);
    }
  } catch (err) {
    throw wrapUsage(err);
  }
  const maskRegions = parseMaskOption(opts.maskRegions);
  if (opts.thresholds !== undefined && opts.thresholds !== null) {
    const resolvedThresholds = resolveVisualDiffThresholds(opts.thresholds);
    if (resolvedThresholds.problems.length > 0) {
      throw new UsageConfigError(`invalid thresholds option: ${resolvedThresholds.problems.join('; ')}`);
    }
  }

  let outPaths;
  try {
    outPaths = resolveCompareOutputPaths({ ...opts, gameId });
    assertComparePathsAllowed({ ...opts, gameId }, outPaths);
  } catch (err) {
    throw wrapUsage(err);
  }

  const offline = Boolean(opts.originalPath && opts.airPath);
  if ((opts.originalPath && !opts.airPath) || (!opts.originalPath && opts.airPath)) {
    throw new UsageConfigError('--original and --air must be given together (offline mode) or both omitted (capture mode)');
  }

  const consoleErrorAllowlist = opts.consoleErrorAllowlist;
  const reasons = [];
  let originalBytes = null;
  let airBytes = null;
  let originalImage = null;
  let airImage = null;
  let captureMeta = null;
  let airMeta = null;
  let sampleReport = null;
  let sampleExitCode;

  if (offline) {
    originalBytes = readInputPng(opts.originalPath, 'original');
    airBytes = readInputPng(opts.airPath, 'air');
    captureMeta = { mode: 'offline', originalPath: path.resolve(opts.originalPath), airPath: path.resolve(opts.airPath) };
  }

  // Remove stale image outputs from an earlier run in a reused outDir (after
  // guards and offline input reads), so a failed re-run never leaves stale
  // original.png/air.png/diff.png beside the new report.
  for (const stalePath of [outPaths.originalOutPath, outPaths.airOutPath, outPaths.diffOutPath, outPaths.triptychOutPath, outPaths.hotspotSheetOutPath]) {
    try {
      fs.rmSync(stalePath, { force: true });
    } catch {
      // Best-effort stale cleanup.
    }
  }

  if (!offline) {
    let sharedGameDir = opts.gameDir ? path.resolve(opts.gameDir) : null;
    let sharedGamesRoot = opts.gamesRoot ? path.resolve(opts.gamesRoot) : null;
    try {
      const resolvedPaths = resolveGameDirForVisualDiff(opts, gameId);
      sharedGameDir = resolvedPaths.gameDir;
      if (resolvedPaths.gamesRoot) sharedGamesRoot = resolvedPaths.gamesRoot;
    } catch {
      // Leave explicit values; capture stages fail closed on invalid paths.
    }
    const airSystemFonts = opts.systemFonts === true;

    const captureOriginalFn = deps.captureOriginalFn || captureOriginalScreenshot;
    const captured = await captureOriginalFn({
      gameId,
      gameDir: sharedGameDir,
      gamesRoot: sharedGamesRoot,
      url: opts.url,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs,
      settleMs,
      ...(frozenClockMs === null ? {} : { frozenClockMs }),
      ...(advanceMs === undefined ? {} : { advanceMs }),
      ...(virtualStepMs === undefined ? {} : { virtualStepMs }),
      waitForExpression: opts.waitForExpression,
      ...(opts.stepsFile !== undefined ? { stepsFile: opts.stepsFile } : {}),
      ...(opts.stepsJson !== undefined ? { stepsJson: opts.stepsJson } : {}),
      ...(Array.isArray(opts.steps) ? { steps: opts.steps } : {}),
      ...(stepsTimeoutMs === null ? {} : { stepsTimeoutMs }),
      ...(stepScreenshotSettleMs === null ? {} : { stepScreenshotSettleMs }),
      stepsOutDir: outPaths.outDir,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
      consoleErrorAllowlist,
    }, deps);
    const evaluated = evaluateOriginalCapture(captured, consoleErrorAllowlist);
    // M997: --no-air is original-only capture smoke, NEVER a self-diff. The
    // fake `airBytes = originalBytes` copy and the resulting `identical=true`
    // report are removed: no AIR arm runs, no diff is computed, and parity
    // fields are null-poisoned below. Capture-error fail-closed checks above
    // are unchanged.
    const originalMode = opts.noAir === true ? 'original-only' : 'capture';
    captureMeta = { mode: originalMode, ...evaluated.meta };
    if (evaluated.problems.length > 0) {
      reasons.push(`original capture failed: ${evaluated.problems.join('; ')}`);
    } else {
      originalBytes = evaluated.bytes;
    }
    if (opts.noAir === true) {
      airMeta = { mode: 'original-only', ok: false, error: 'AIR arm skipped (--no-air original-only; no AIR capture ran)' };
    }

    if (opts.noAir !== true) {
      const captureAirFn = deps.captureAirFn || captureAirSampleScreenshot;
      const airCaptured = await captureAirFn({
        gameId,
        gameDir: sharedGameDir,
        gamesRoot: sharedGamesRoot,
        chromePath: opts.chromePath,
        width,
        height,
        dpr,
        timeoutMs,
        minFrames,
        ...(frozenClockMs === null ? {} : { frozenClockMs }),
        // Scripted-steps parity (M997/M1485): forward the caller's steps and
        // frozen-pump controls so the AIR arm drives the identical sequence
        // as the original arm instead of silently dropping them. Absent
        // values stay absent (legacy no-steps behavior unchanged).
        ...(opts.stepsFile !== undefined ? { stepsFile: opts.stepsFile } : {}),
        ...(opts.stepsJson !== undefined ? { stepsJson: opts.stepsJson } : {}),
        ...(Array.isArray(opts.steps) ? { steps: opts.steps } : {}),
        ...(advanceMs === undefined ? {} : { advanceMs }),
        ...(virtualStepMs === undefined ? {} : { virtualStepMs }),
        ...(stepsTimeoutMs === null ? {} : { stepsTimeoutMs }),
        ...(stepScreenshotSettleMs === null ? {} : { stepScreenshotSettleMs }),
        ...(opts.cdpTimeoutMs !== undefined && opts.cdpTimeoutMs !== null ? { cdpTimeoutMs: opts.cdpTimeoutMs } : {}),
        scriptErrors: opts.scriptErrors,
        systemFonts: airSystemFonts,
        fontsDir: opts.fontsDir,
        ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
        env: opts.env,
        existsSync: opts.existsSync,
        statSync: opts.statSync,
        reportPath: outPaths.airRunnerReportPath || undefined,
        screenshotPath: outPaths.airOutPath,
      }, deps);
      const evaluatedAir = evaluateAirCapture(airCaptured);
      sampleReport = isObjectLike(airCaptured) && isObjectLike(airCaptured.report) ? airCaptured.report : null;
      sampleExitCode = isObjectLike(airCaptured) && typeof airCaptured.exitCode === 'number'
        ? airCaptured.exitCode
        : undefined;
      airMeta = {
        mode: 'air-sample-runner',
        ...(frozenClockMs === null ? {} : { frozenClockMs }),
        systemFonts: airSystemFonts,
        ...(opts.fontsDir ? { fontsDir: String(opts.fontsDir) } : {}),
        ...evaluatedAir.meta,
      };
      if (evaluatedAir.problems.length > 0) {
        reasons.push(`air sample failed: ${evaluatedAir.problems.join('; ')}`);
      } else {
        airBytes = evaluatedAir.bytes;
      }
    }
  }

  const originalOnly = !offline && opts.noAir === true;
  let diff = null;
  let overlayBytes = null;
  if (originalOnly) {
    // M997: never decode-as-AIR or self-diff the original in --no-air mode.
    // Decode the original best-effort ONLY for viewport dimensions; the
    // report's summary/parity stays null and no diff artifacts are built.
    if (originalBytes) {
      try {
        originalImage = normalizeImageInput(originalBytes, 'original');
      } catch {
        originalImage = null;
      }
    }
  } else if (originalBytes && airBytes) {
    try {
      originalImage = normalizeImageInput(originalBytes, 'original');
      airImage = normalizeImageInput(airBytes, 'air');
      diff = computeVisualDiff(originalImage, airImage, { tolerance, tileSize, topRegions, maskRegions });
    } catch (err) {
      reasons.push(`visual diff failed: ${err && err.message ? err.message : String(err)}`);
      diff = null;
    }
  } else {
    reasons.push('missing screenshot(s) for diff (fail-closed)');
  }

  if (diff && originalImage && airImage) {
    try {
      const overlay = buildDiffOverlayImage(originalImage, airImage, { tolerance, maskRegions });
      overlayBytes = encodeImagePng(overlay);
    } catch (err) {
      reasons.push(`diff overlay build failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  // M888 gallery artifacts (pure Node PNG encode, like the overlay): the
  // side-by-side triptych plus the top-N hotspot tile crop contact sheet.
  // The sheet is null (and never written) when there are no hotspot tiles.
  let triptychBytes = null;
  let hotspotSheetBytes = null;
  let hotspotSheetTileCount = 0;
  if (diff && originalImage && airImage) {
    try {
      const triptych = buildTriptychImage(originalImage, airImage, { tolerance, amplify: diffAmplify });
      triptychBytes = encodeImagePng(triptych);
    } catch (err) {
      reasons.push(`triptych build failed: ${err && err.message ? err.message : String(err)}`);
    }
    try {
      const sheet = buildHotspotContactSheetImage(originalImage, airImage, {
        tolerance,
        amplify: diffAmplify,
        limit: hotspotSheetTiles,
        diff,
      });
      if (sheet) {
        hotspotSheetBytes = encodeImagePng(sheet);
        hotspotSheetTileCount = Array.isArray(sheet.tiles) ? sheet.tiles.length : 0;
      }
    } catch (err) {
      reasons.push(`hotspot sheet build failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const actualWidth = diff ? diff.width : (originalImage ? originalImage.width : (airImage ? airImage.width : null));
  const actualHeight = diff ? diff.height : (originalImage ? originalImage.height : (airImage ? airImage.height : null));
  const reportViewport = {
    width: actualWidth,
    height: actualHeight,
    dpr: offline ? null : dpr,
  };
  const requestedViewport = offline ? null : { width, height, dpr };
  const reportInput = {
    original: originalImage,
    air: airImage,
    originalBytes,
    airBytes,
    diff,
    ...(triptychBytes ? { triptychBytes } : {}),
    ...(hotspotSheetBytes ? { hotspotSheetBytes } : (originalImage && airImage ? { hotspotSheetBytes: null } : {})),
    triptychFile: path.basename(outPaths.triptychOutPath),
    hotspotSheetFile: path.basename(outPaths.hotspotSheetOutPath),
    gallery: { amplify: diffAmplify, hotspotTiles: hotspotSheetTiles },
    ...(opts.thresholds ? { thresholds: { tolerance, ...opts.thresholds } } : {}),
    extraReasons: reasons,
    meta: {
      gameId,
      label: opts.label || null,
      notes: opts.notes || null,
      viewport: reportViewport,
      requestedViewport,
      capture: { original: captureMeta, air: airMeta },
    },
  };
  const report = buildVisualDiffReport(reportInput);
  const html = buildVisualDiffHtmlReport({ ...reportInput, overlayBytes });
  const markdown = buildVisualDiffMarkdownReport(reportInput);

  if (originalOnly) {
    // M997 original-only poison: post-process the report so a survey can
    // never mistake this capture smoke for passing AIR parity. Capture
    // health (`pass`/`ok` from the build above, original digest, load /
    // console / page-error evidence) is preserved; every parity field is
    // null and the self-diff artifacts are absent. `report.summary` null is
    // the historical "no diff" shape; top-level parity fields are explicit.
    report.mode = 'original-only';
    // `pass`/`ok` describe CAPTURE health in original-only mode: drop the
    // builder's diff/air-missing reasons (no AIR arm exists to be missing)
    // and derive the verdict from the original capture evaluation.
    report.reasons = report.reasons.filter((r) => !/diff result missing|air image missing/.test(r));
    const originalCaptureOk = Boolean(captureMeta && captureMeta.ok === true);
    report.pass = originalCaptureOk && report.reasons.length === 0;
    report.ok = report.pass;
    report.summary = null;
    report.airParity = null;
    report.identical = null;
    report.diffPixels = null;
    report.diffRatio = null;
    report.note = 'original-only capture (--no-air): no AIR arm ran and no parity diff was computed; identical/diffPixels/diffRatio/airParity are null because there is no AIR screenshot to compare. pass/ok describe capture health only, not AIR parity.';
    if (report.images) report.images.air = { present: false, byteLength: 0, sha256: null };
    if (report.images) report.images.overlay = { present: false, byteLength: 0, sha256: null };
    if (report.images) report.images.triptych = { present: false, byteLength: 0, sha256: null };
    if (report.images) report.images.hotspotSheet = { present: false, byteLength: 0, sha256: null };
    if (report.artifacts) {
      report.artifacts.triptych = null;
      report.artifacts.hotspotSheet = null;
    }
    report.thresholdVerdict = null;
    report.topRegions = [];
    report.tiles = [];
    report.grid = null;
    // HTML/Markdown were built from the pre-poison report; rebuild so the
    // rendered equality claim also disappears (summary missing, AIR panel
    // unavailable, no self-diff overlay/triptych bytes embedded).
    const poisonedHtml = buildVisualDiffHtmlReport({
      ...reportInput,
      air: null,
      airBytes: null,
      diff: null,
      triptychBytes: null,
      hotspotSheetBytes: null,
      overlayBytes: null,
      meta: { ...reportInput.meta, notes: report.note },
    });
    const poisonedMarkdown = buildVisualDiffMarkdownReport({
      ...reportInput,
      air: null,
      airBytes: null,
      diff: null,
      triptychBytes: null,
      hotspotSheetBytes: null,
      meta: { ...reportInput.meta, notes: report.note },
    });
    // Write outputs only after every path was guard-checked above.
    // Original-only: original.png (+ step-*.png already written by the
    // capture) and report files only — NEVER air.png/diff.png/triptych.png.
    if (originalBytes && originalBytes.byteLength > 0) writeFileGuarded(outPaths.originalOutPath, originalBytes);
    writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
    writeFileGuarded(outPaths.htmlPath, poisonedHtml);
    if (outPaths.markdownPath) writeFileGuarded(outPaths.markdownPath, poisonedMarkdown);

    return {
      report,
      html: poisonedHtml,
      markdown: poisonedMarkdown,
      exitCode: report.pass ? 0 : 1,
      outPaths,
      originalBytes,
      airBytes: null,
      overlayBytes: null,
      triptychBytes: null,
      hotspotSheetBytes: null,
      hotspotSheetTileCount: 0,
      sampleReport: null,
      sampleExitCode: undefined,
      steps: captureMeta ? (captureMeta.stepsResults || captureMeta.steps || null) : null,
      stepsResults: captureMeta ? (captureMeta.stepsResults || null) : null,
      stepsPass: captureMeta ? (captureMeta.stepsPass ?? null) : null,
      stepScreenshots: captureMeta ? (captureMeta.stepScreenshots || []) : [],
    };
  }

  // Write outputs only after every path was guard-checked above. Screenshots
  // are written only when the capture succeeded; report JSON/HTML are always
  // written so a fail-closed run still leaves evidence behind (never under
  // reports/).
  if (originalBytes && originalBytes.byteLength > 0) writeFileGuarded(outPaths.originalOutPath, originalBytes);
  if (airBytes && airBytes.byteLength > 0 && !offline) writeFileGuarded(outPaths.airOutPath, airBytes);
  if (overlayBytes && overlayBytes.byteLength > 0) writeFileGuarded(outPaths.diffOutPath, overlayBytes);
  if (triptychBytes && triptychBytes.byteLength > 0) writeFileGuarded(outPaths.triptychOutPath, triptychBytes);
  if (hotspotSheetBytes && hotspotSheetBytes.byteLength > 0) writeFileGuarded(outPaths.hotspotSheetOutPath, hotspotSheetBytes);
  writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
  writeFileGuarded(outPaths.htmlPath, html);
  if (outPaths.markdownPath) writeFileGuarded(outPaths.markdownPath, markdown);

  return {
    report,
    html,
    markdown,
    exitCode: report.pass ? 0 : 1,
    outPaths,
    originalBytes,
    airBytes,
    overlayBytes,
    triptychBytes,
    hotspotSheetBytes,
    hotspotSheetTileCount,
    sampleReport,
    sampleExitCode,
    steps: captureMeta ? (captureMeta.stepsResults || captureMeta.steps || null) : null,
    stepsResults: captureMeta ? (captureMeta.stepsResults || null) : null,
    stepsPass: captureMeta ? (captureMeta.stepsPass ?? null) : null,
    stepScreenshots: captureMeta ? (captureMeta.stepScreenshots || []) : [],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseCompareArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatCompareHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatCompareHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runVisualDiffCompare(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        identical: result.report.summary ? result.report.summary.identical : null,
        windowValid: result.report.windowValid,
        perfClaim: result.report.perfClaim,
        exitCode: result.exitCode,
        schema: result.report.schema,
        gameId: result.report.gameId,
        viewport: result.report.viewport,
        requestedViewport: result.report.requestedViewport,
        summary: result.report.summary,
        thresholds: result.report.thresholds,
        thresholdVerdict: result.report.thresholdVerdict,
        topRegions: result.report.topRegions.slice(0, 3),
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.outPaths.reportPath,
        htmlPath: result.outPaths.htmlPath,
        markdownPath: result.outPaths.markdownPath,
        originalPath: result.outPaths.originalOutPath,
        airPath: result.outPaths.airOutPath,
        diffPath: result.outPaths.diffOutPath,
        triptychPath: result.report.artifacts && result.report.artifacts.triptych ? result.outPaths.triptychOutPath : null,
        hotspotSheetPath: result.report.artifacts && result.report.artifacts.hotspotSheet ? result.outPaths.hotspotSheetOutPath : null,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err instanceof UsageConfigError
        || /refusing to write|refusing to overwrite|gameId must|unknown argument|missing value|must be given together|input unreadable|tolerance must|mask region|mask JSON|must be a positive|must be a non-negative|must be a finite/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
