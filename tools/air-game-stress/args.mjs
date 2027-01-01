/**
 * CLI argument parsing, path guards and shared constants for the real-game
 * stress runner. Pure Node; no fs writes, no browser.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRESS_GAME_IDS } from './trajectories.mjs';
import { findMainRepoRoot } from '../air-demo/run-headless.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const REPORT_SCHEMA = 'audit-game-stress-report/1';
export const WINDOW_VALID = false;
export const WINDOW_VALID_REASONS = Object.freeze(['development-slot-window-no-chrome-lock']);
export const DEFAULT_ORDER = 'abba';
export const DEFAULT_WINDOW_MS = 10000;
export const DEFAULT_SEED = 0;
export const DEFAULT_MAX_RUN_MS = 240000;
export const DEFAULT_READY_TIMEOUT_MS = 60000;
export const ORIG_LOAD_SETTLE_MS = 3000;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Validate `--out`: required, and must not point at (or inside) any directory
 * segment named `reports` (case-insensitive; `a/../reports` normalises first).
 * Throws UsageError (exit 2) when missing or forbidden. Returns resolved path.
 */
export function validateOutDir(outArg) {
  if (typeof outArg !== 'string' || outArg.trim() === '') {
    throw new UsageError('missing required --out <dir>');
  }
  const resolved = path.resolve(outArg.trim());
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new UsageError(`--out must not point at reports/ (case-insensitive): ${outArg}`);
  }
  return resolved;
}

export function orderArms(order) {
  if (order === 'ab') return Object.freeze(['orig', 'audit']);
  if (order === 'abba') return Object.freeze(['orig', 'audit', 'audit', 'orig']);
  throw new UsageError(`--order must be "ab" or "abba", got ${JSON.stringify(order)}`);
}

/** Parse CLI args (pure; no process exit). Throws UsageError on invalid input. */
export function parseArgs(argv, env = process.env) {
  const opts = {
    games: null,
    seed: DEFAULT_SEED,
    windowMs: DEFAULT_WINDOW_MS,
    out: null,
    order: DEFAULT_ORDER,
    uncapped: false,
    skipBuild: false,
    buildDir: null,
    gamesRoot: null,
    maxRunMs: DEFAULT_MAX_RUN_MS,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    font: null,
    fontFallbacks: [],
    shareDir: null,
    help: false,
  };
  const args = Array.from(argv);
  const readValue = (i, inlineVal, flag) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIdx: i };
    if (i + 1 >= args.length) throw new UsageError(`missing value for ${flag}`);
    return { value: args[i + 1], nextIdx: i + 1 };
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (!raw.startsWith('--')) throw new UsageError(`unexpected argument: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === '--games') {
      const r = readValue(i, inlineVal, flag);
      const list = String(r.value).split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) throw new UsageError('--games requires at least one game id');
      for (const id of list) {
        if (!STRESS_GAME_IDS.includes(id)) {
          throw new UsageError(`unknown game id ${JSON.stringify(id)}; allowed: ${STRESS_GAME_IDS.join(',')}`);
        }
      }
      opts.games = list;
      i = r.nextIdx;
    } else if (flag === '--seed') {
      const r = readValue(i, inlineVal, flag);
      opts.seed = Number(r.value);
      if (!Number.isFinite(opts.seed)) throw new UsageError('--seed must be a finite number');
      i = r.nextIdx;
    } else if (flag === '--window-ms') {
      const r = readValue(i, inlineVal, flag);
      opts.windowMs = Number(r.value);
      if (!Number.isFinite(opts.windowMs) || opts.windowMs <= 0) throw new UsageError('--window-ms must be > 0');
      i = r.nextIdx;
    } else if (flag === '--out') {
      const r = readValue(i, inlineVal, flag);
      opts.out = validateOutDir(String(r.value));
      i = r.nextIdx;
    } else if (flag === '--order') {
      const r = readValue(i, inlineVal, flag);
      opts.order = String(r.value);
      orderArms(opts.order);
      i = r.nextIdx;
    } else if (flag === '--uncapped') {
      if (inlineVal !== undefined) throw new UsageError('--uncapped takes no value');
      opts.uncapped = true;
    } else if (flag === '--skip-build') {
      if (inlineVal !== undefined) throw new UsageError('--skip-build takes no value');
      opts.skipBuild = true;
    } else if (flag === '--build-dir') {
      const r = readValue(i, inlineVal, flag);
      opts.buildDir = path.resolve(String(r.value));
      i = r.nextIdx;
    } else if (flag === '--games-root') {
      const r = readValue(i, inlineVal, flag);
      opts.gamesRoot = path.resolve(String(r.value));
      i = r.nextIdx;
    } else if (flag === '--max-run-ms') {
      const r = readValue(i, inlineVal, flag);
      opts.maxRunMs = Number(r.value);
      if (!Number.isFinite(opts.maxRunMs) || opts.maxRunMs <= 0) throw new UsageError('--max-run-ms must be > 0');
      i = r.nextIdx;
    } else if (flag === '--ready-timeout-ms') {
      const r = readValue(i, inlineVal, flag);
      opts.readyTimeoutMs = Number(r.value);
      if (!Number.isFinite(opts.readyTimeoutMs) || opts.readyTimeoutMs <= 0) throw new UsageError('--ready-timeout-ms must be > 0');
      i = r.nextIdx;
    } else if (flag === '--font') {
      const r = readValue(i, inlineVal, flag);
      opts.font = String(r.value);
      i = r.nextIdx;
    } else if (flag === '--font-fallback') {
      const r = readValue(i, inlineVal, flag);
      opts.fontFallbacks.push(String(r.value));
      i = r.nextIdx;
    } else if (flag === '--share-dir') {
      const r = readValue(i, inlineVal, flag);
      opts.shareDir = path.resolve(String(r.value));
      i = r.nextIdx;
    } else {
      throw new UsageError(`unsupported argument: ${flag}`);
    }
  }
  if (opts.help) return deepFreeze(opts);
  if (!opts.out) throw new UsageError('missing required --out <dir>');
  if (!opts.games) opts.games = ['metro-dash', 'clash-royale'];
  if (!opts.gamesRoot) {
    let mainRoot = REPO_ROOT;
    try { mainRoot = findMainRepoRoot(REPO_ROOT); } catch { /* fall back to repo root */ }
    opts.gamesRoot = path.join(mainRoot, 'out', 'smoke-games');
  }
  if (!opts.buildDir) opts.buildDir = path.join(opts.out, 'adapter-build');
  if (opts.font === null && env !== null && typeof env === 'object') {
    const envFont = typeof env.AUDIT_STRESS_FONT === 'string' ? env.AUDIT_STRESS_FONT.trim() : '';
    if (envFont) opts.font = envFont;
  }
  return deepFreeze(opts);
}

export function formatUsage() {
  return [
    'Usage: node tools/air-game-stress/run-game-stress.mjs --games <a,b> --out <dir> [options]',
    '  --games <ids>            comma list from: ' + STRESS_GAME_IDS.join(','),
    '  --seed <n>               trajectory seed (default ' + DEFAULT_SEED + ')',
    '  --window-ms <ms>         measurement window (default ' + DEFAULT_WINDOW_MS + ')',
    '  --out <dir>              output directory (required; never reports/)',
    '  --order ab|abba          arm order (default abba)',
    '  --uncapped               add --disable-gpu-vsync --disable-frame-rate-limit',
    '  --skip-build             reuse existing --build-dir adapter build',
    '  --build-dir <dir>        adapter build dir (default <out>/adapter-build)',
    '  --games-root <dir>       original games root (default <mainRoot>/out/smoke-games)',
    '  --max-run-ms <ms>        overall watchdog timeout (default ' + DEFAULT_MAX_RUN_MS + ')',
    '  --ready-timeout-ms <ms>  per-arm readiness timeout (default ' + DEFAULT_READY_TIMEOUT_MS + ')',
    '  --font <ttf>             primary font for adapter build',
    '  --font-fallback <ttf>    fallback font (repeatable)',
    '  --share-dir <dir>        optional directory to receive selftest-report.json + key shots',
    'All reports are development-slot reference windows: windowValid=false.',
  ].join('\n');
}
