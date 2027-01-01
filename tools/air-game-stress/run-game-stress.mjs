/**
 * Real-game battle/run stress runner CLI (original vs audit) with identical
 * deterministic input trajectories replayed via CDP trusted input events.
 *
 * - Launches ONE headless Chrome per invocation (1 `.team/slots` slot via the
 *   repository's acquireBrowserSlot; never touches chrome.lock), runs arms
 *   sequentially (`abba` by default, `ab` for quick self-tests).
 * - Original games are served verbatim from `<games-root>/<game>/site`
 *   (`/orig/<game>/...`); audit arms from the built adapter directory
 *   (`/audit/<game>/...`, shared engine at `/audit/__engine/...` and
 *   `/__engine/...`).
 * - All performance numbers are development-slot reference windows only:
 *   every report carries `windowValid:false` and
 *   `windowValidReasons:['development-slot-window-no-chrome-lock']`.
 *
 * Usage:
 *   node tools/air-game-stress/run-game-stress.mjs --games metro-dash,clash-royale \
 *     --seed 42 --window-ms 10000 --out out/game-stress-selftest \
 *     [--order ab|abba] [--uncapped] [--skip-build] [--build-dir <dir>]
 *     [--games-root <dir>] [--max-run-ms <ms>] [--font <ttf>] [--font-fallback <ttf>]
 *
 * Exit codes: 0 = report written, 1 = fatal runner error, 2 = usage/guard error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  REPO_ROOT,
  REPORT_SCHEMA,
  WINDOW_VALID,
  WINDOW_VALID_REASONS,
  DEFAULT_ORDER,
  DEFAULT_WINDOW_MS,
  DEFAULT_SEED,
  DEFAULT_MAX_RUN_MS,
  DEFAULT_READY_TIMEOUT_MS,
  ORIG_LOAD_SETTLE_MS,
  UsageError,
  validateOutDir,
  orderArms,
  parseArgs,
  formatUsage,
} from './args.mjs';
import { GAME_PLANS } from './game-plans.mjs';
import { computeCpuMetrics, percentile, summarizeDispatch, summarizeRaf, mean } from './metrics.mjs';
import { runStress, summarizeReport, buildAdapter, findChrome, defaultChromeCandidates } from './orchestrate.mjs';

export {
  REPO_ROOT,
  REPORT_SCHEMA,
  WINDOW_VALID,
  WINDOW_VALID_REASONS,
  DEFAULT_ORDER,
  DEFAULT_WINDOW_MS,
  DEFAULT_SEED,
  DEFAULT_MAX_RUN_MS,
  DEFAULT_READY_TIMEOUT_MS,
  ORIG_LOAD_SETTLE_MS,
  GAME_PLANS,
  UsageError,
  validateOutDir,
  orderArms,
  parseArgs,
  formatUsage,
  computeCpuMetrics,
  percentile,
  summarizeDispatch,
  summarizeRaf,
  mean,
  runStress,
  summarizeReport,
  buildAdapter,
  findChrome,
  defaultChromeCandidates,
};

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`usage error: ${err.message}\n`);
      process.stderr.write(formatUsage() + '\n');
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(formatUsage() + '\n');
    return 0;
  }
  try {
    const report = await runStress(opts, {
      log: (msg) => process.stdout.write(`[stress] ${msg}\n`),
    });
    process.stdout.write(`[stress] report: ${report.reportPath}\n`);
    process.stdout.write(`[stress] gateOk=${report.gateOk} meaningful=${report.meaningful} windowValid=false\n`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`usage error: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`stress runner failed: ${err && err.message ? err.message : String(err)}\n`);
    return 1;
  }
}

function isDirectInvocation() {
  try {
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
    const self = path.resolve(fileURLToPath(import.meta.url));
    return entry !== '' && entry.toLowerCase() === self.toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  // Top-level await keeps the process alive even if the returned promise is
  // long (Chrome run) and guarantees cleanup has completed before exit code.
  const code = await main();
  process.exitCode = code;
}
