#!/usr/bin/env node
/**
 * CLI entry for local hardware-GPU exclusive performance window harness.
 *
 * Usage:
 *   node audit/tools/air-perf/run-air-perf.mjs --self-test [--out <dir-or-report.json>] [--rounds N] [--require-valid-window]
 *   node audit/tools/air-perf/run-air-perf.mjs (--url <url> | --serve-dir <dir> [--path </index.html>]) [--selector <css>] [--rounds N]
 *
 * Options:
 *   --self-test                 Run built-in WebGL2 fixture (written under OS temp or --fixture-dir)
 *   --out <path>                Output directory or report.json path.
 *                               Default: <auditDir>/out/air-perf/<timestamp>/report.json
 *                               REFUSED if resolved path contains a `reports` path segment
 *                               (case-insensitive, segment boundary aware).
 *   --rounds <n>                Number of measurement rounds (default: self-test 3, otherwise 5)
 *   --selector <css>            Optional CSS selector to click for interaction latency
 *   --url <url>                 Target page URL (mutually exclusive with --serve-dir)
 *   --serve-dir <dir>           Static directory to serve locally
 *   --path <subpath>            Entry HTML subpath under serveDir (default: /index.html)
 *   --repo-root <dir>           Root used to locate main checkout .team (default: git main checkout)
 *   --chrome <path>             Chrome executable path (default: CHROME env or system Chrome)
 *   --playwright-from <path>    Directory / package.json / specifier to resolve Playwright from
 *   --headless                  Force headless launch attempt first (default)
 *   --headed                    Launch headed (headless:false) directly
 *   --timeout-ms <ms>           Lock acquisition timeout (default 120000)
 *   --require-valid-window      Exit 1 if report.windowValid === false (otherwise exit 0 when flow completes)
 *   --hud-stress                Use the deterministic flippy-knife-style 10Hz HUD stress
 *                               fixture instead of --self-test (one HUD text write per
 *                               100ms simulated bucket; combinable with --abba-pairs only
 *                               via --serve-dir/--url for the real game)
 *   --abba-pairs <n>            ABBA PLAN ONLY in this CLI: record an ABBA
 *                               (A B B A x n, n in [1,1000]) pairing plan in the
 *                               report only. No arm is executed by this CLI and
 *                               abbaComparison stays null -- a recorded plan is
 *                               NOT a paired orig-vs-air measurement. The paired
 *                               executor is the programmatic runner in
 *                               tools/air-perf/abba-runner.mjs (caller-injected arms).
 *                               Arm labels default orig/air; see --abba-a/--abba-b.
 *   --help, -h                  Show usage
 *
 * Exit codes:
 *   0 = measurement flow completed (windowValid recorded in report.json); with --require-valid-window also requires windowValid===true
 *   1 = measurement failed, or --require-valid-window set and windowValid===false
 *   2 = invalid arguments (unknown flag, missing value, bad number, conflicting inputs, refused --out path)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPerfHarness } from './harness.mjs';
import { writeSelfTestFixture, writeHudStressFixture } from './fixture.mjs';
import { buildAbbaOrder, ABBA_PAIRS_CAP } from './pure-stats.mjs';

export const AIR_PERF_CLI_EXIT = Object.freeze({
  OK: 0,
  INVALID_WINDOW_OR_RUN_FAILURE: 1,
  INVALID_ARGUMENTS: 2,
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(HERE, '..', '..');

export class CliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliArgumentError';
    this.exitCode = 2;
  }
}

function requireValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || typeof next !== 'string' || next.length === 0 || next.startsWith('--')) {
    throw new CliArgumentError(`Option ${flag} requires a non-empty value`);
  }
  return next;
}

function parsePositiveInt(raw, flag) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new CliArgumentError(`Option ${flag} expects a positive integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 1000000) {
    throw new CliArgumentError(`Option ${flag} out of range: ${raw}`);
  }
  return n;
}

// --abba-pairs is capped here (exit 2 at parse) at the same bound
// buildAbbaOrder enforces, so an oversized value fails as an argument
// error instead of silently recording an invalid empty plan.
function parseAbbaPairs(raw, flag) {
  const n = parsePositiveInt(raw, flag);
  if (n > ABBA_PAIRS_CAP) {
    throw new CliArgumentError(`Option ${flag} out of range: ${raw} (max ${ABBA_PAIRS_CAP})`);
  }
  return n;
}

export function isReportsPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(/[\\/]+/);
  return parts.some((segment) => segment.toLowerCase() === 'reports');
}

export function resolveReportFilePath(outArg, nowMs = Date.now(), auditDir = DEFAULT_AUDIT_DIR) {
  if (!outArg) {
    const defaultDir = path.join(auditDir, 'out', 'air-perf', new Date(nowMs).toISOString().replace(/[:.]/g, '-'));
    const candidate = path.join(defaultDir, 'report.json');
    if (isReportsPath(candidate)) throw new CliArgumentError(`Refusing to write under reports/: ${candidate}`);
    return candidate;
  }
  const abs = path.resolve(String(outArg));
  if (isReportsPath(abs)) {
    throw new CliArgumentError(`Refusing to write performance report under a reports/ directory (case-insensitive): ${abs}`);
  }
  if (/\.json$/i.test(abs)) return abs;
  return path.join(abs, 'report.json');
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new CliArgumentError('argv must be an array');
  const args = {
    selfTest: false,
    out: null,
    rounds: null,
    selector: null,
    url: null,
    serveDir: null,
    path: '/index.html',
    repoRoot: null,
    chrome: null,
    playwrightFrom: null,
    headless: true,
    timeoutMs: 120000,
    requireValidWindow: false,
    hudStress: false,
    abbaPairs: null,
    abbaA: 'orig',
    abbaB: 'air',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--self-test': args.selfTest = true; break;
      case '--out': args.out = requireValue(argv, i, a); i += 1; break;
      case '--rounds': args.rounds = parsePositiveInt(requireValue(argv, i, a), a); i += 1; break;
      case '--selector': args.selector = requireValue(argv, i, a); i += 1; break;
      case '--url': args.url = requireValue(argv, i, a); i += 1; break;
      case '--serve-dir': args.serveDir = requireValue(argv, i, a); i += 1; break;
      case '--path': args.path = requireValue(argv, i, a); i += 1; break;
      case '--repo-root': args.repoRoot = requireValue(argv, i, a); i += 1; break;
      case '--chrome': args.chrome = requireValue(argv, i, a); i += 1; break;
      case '--playwright-from': args.playwrightFrom = requireValue(argv, i, a); i += 1; break;
      case '--headless': args.headless = true; break;
      case '--headed': args.headless = false; break;
      case '--timeout-ms': args.timeoutMs = parsePositiveInt(requireValue(argv, i, a), a); i += 1; break;
      case '--require-valid-window': args.requireValidWindow = true; break;
      case '--hud-stress': args.hudStress = true; break;
      case '--abba-pairs': args.abbaPairs = parseAbbaPairs(requireValue(argv, i, a), a); i += 1; break;
      case '--abba-a': args.abbaA = requireValue(argv, i, a); i += 1; break;
      case '--abba-b': args.abbaB = requireValue(argv, i, a); i += 1; break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new CliArgumentError(`Unknown argument: ${String(a)}`);
    }
  }

  if (args.help) return args;

  if (args.selfTest && (args.url || args.serveDir)) {
    throw new CliArgumentError('--self-test cannot be combined with --url or --serve-dir');
  }
  if (args.hudStress && args.selfTest) {
    throw new CliArgumentError('--hud-stress cannot be combined with --self-test');
  }
  if (args.hudStress && (args.url || args.serveDir)) {
    throw new CliArgumentError('--hud-stress cannot be combined with --url or --serve-dir');
  }
  if (args.abbaA === args.abbaB) {
    throw new CliArgumentError('--abba-a and --abba-b must be distinct arm labels');
  }
  if (!args.selfTest && !args.hudStress) {
    if (args.url && args.serveDir) {
      throw new CliArgumentError('--url and --serve-dir are mutually exclusive');
    }
    if (!args.url && !args.serveDir) {
      throw new CliArgumentError('Non-self-test mode requires either --url <url> or --serve-dir <dir>');
    }
  }

  // Validate --out eagerly so invalid --out fails with exit 2 even before browser work.
  if (args.out && isReportsPath(args.out)) {
    throw new CliArgumentError(`Refusing to write --out under a reports/ directory (case-insensitive): ${path.resolve(args.out)}`);
  }
  return args;
}

export function formatUsage() {
  return [
    'Usage:',
    '  node audit/tools/air-perf/run-air-perf.mjs --self-test [--out <dir-or-json>] [--rounds N] [--require-valid-window]',
    '  node audit/tools/air-perf/run-air-perf.mjs --hud-stress [--out <dir-or-json>] [--rounds N] [--abba-pairs N]  (abba-pairs = plan only; paired executor = abba-runner.mjs)',
    '  node audit/tools/air-perf/run-air-perf.mjs (--url <url> | --serve-dir <dir> [--path </index.html>]) [--selector <css>] [--rounds N] [--abba-pairs N]  (abba-pairs = plan only; paired executor = abba-runner.mjs)',
    '',
    'Exit codes: 0=completed (and windowValid when --require-valid-window), 1=invalid window with --require-valid-window or run failure, 2=argument error.',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || ((line) => process.stdout.write(String(line) + '\n'));
  const stderr = deps.stderr || ((line) => process.stderr.write(String(line) + '\n'));
  const nowImpl = deps.nowImpl || (() => Date.now());
  const runHarnessImpl = deps.runPerfHarness || runPerfHarness;

  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      stdout(formatUsage());
      return 0;
    }
    if (args.out) resolveReportFilePath(args.out, nowImpl(), deps.auditDir || DEFAULT_AUDIT_DIR);
  } catch (err) {
    stderr(`[air-perf] argument error: ${err && err.message ? err.message : String(err)}`);
    return AIR_PERF_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let fixtureCleanup = null;
  let scenario = null;
  let url = args.url;
  let serveDir = args.serveDir || null;
  let urlPath = args.path || '/index.html';
  let rounds = args.rounds || (args.selfTest || args.hudStress ? 3 : 5);
  let selector = args.selector;

  if (args.hudStress) {
    const fixtureBase = path.join(os.tmpdir(), `air-perf-hud-fixture-${process.pid}-${nowImpl()}`);
    const fx = writeHudStressFixture(fixtureBase);
    fixtureCleanup = () => {
      try { fs.rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    serveDir = fx.dir;
    urlPath = fx.urlPath;
    scenario = {
      name: 'air-perf-hud-stress-10hz',
      viewport: { width: 390, height: 844 },
      interactions: [],
      soakCycles: 0,
    };
  } else if (args.selfTest) {
    const fixtureBase = path.join(os.tmpdir(), `air-perf-fixture-${process.pid}-${nowImpl()}`);
    const fx = writeSelfTestFixture(fixtureBase);
    fixtureCleanup = () => {
      try { fs.rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    serveDir = fx.dir;
    urlPath = fx.urlPath;
    selector = selector || '#change-color';
    scenario = {
      name: 'air-perf-self-test-webgl2',
      viewport: { width: 1280, height: 800 },
      interactions: [{ selector, action: 'click', rounds: 12 }],
      soakCycles: 20,
    };
  }

  const reportPath = resolveReportFilePath(args.out, nowImpl(), deps.auditDir || DEFAULT_AUDIT_DIR);

  let result;
  try {
    result = await runHarnessImpl({
      repoRoot: args.repoRoot || deps.repoRoot || process.cwd(),
      scenario,
      url: url || undefined,
      serveDir: serveDir || undefined,
      urlPath: url && !serveDir ? undefined : urlPath,
      path: urlPath,
      rounds,
      selector: selector || undefined,
      timeoutMs: args.timeoutMs,
      headless: args.headless,
      chromePath: args.chrome || undefined,
      playwrightFrom: args.playwrightFrom || undefined,
      nowImpl,
      measureOptions: {
        interactionRounds: 12,
        idleDurationMs: 2000,
      },
      // M16: ABBA pairing plan only in this CLI: pure plan recorded in the
      // report only -- this CLI runs no arm, produces no abbaRuns, and
      // abbaComparison stays null. The paired executor is the programmatic
      // tools/air-perf/abba-runner.mjs (caller-injected arms). buildAbbaOrder
      // caps pairs at ABBA_PAIRS_CAP, already enforced at parse (exit 2), so
      // this plan is valid whenever abbaPairs is set.
      abbaPlan: args.abbaPairs ? buildAbbaOrder([args.abbaA, args.abbaB], args.abbaPairs) : null,
    });
  } catch (err) {
    stderr(`[air-perf] harness error: ${err && err.message ? err.message : String(err)}`);
    return AIR_PERF_CLI_EXIT.INVALID_WINDOW_OR_RUN_FAILURE;
  } finally {
    if (fixtureCleanup) fixtureCleanup();
  }

  const report = result && result.report ? result.report : null;
  if (!report || typeof report !== 'object') {
    stderr('[air-perf] harness did not return a report object');
    return AIR_PERF_CLI_EXIT.INVALID_WINDOW_OR_RUN_FAILURE;
  }

  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  } catch (err) {
    stderr(`[air-perf] failed to write report.json: ${err && err.message ? err.message : String(err)}`);
    return AIR_PERF_CLI_EXIT.INVALID_WINDOW_OR_RUN_FAILURE;
  }

  const s = report.summary || {};
  const t = s.timing || {};
  const fmt = (obj) => (obj && obj.p50 !== null && obj.p50 !== undefined ? Number(obj.p50).toFixed(3) : 'null');
  stdout(`[air-perf] report: ${reportPath}`);
  stdout(`[air-perf] windowValid=${report.windowValid} formalGate=${report.formalGate} usedHeadless=${report.chrome && report.chrome.usedHeadless} gpu.isHardwareGpu=${report.gpu && report.gpu.isHardwareGpu}`);
  stdout(`[air-perf] gpu.renderer=${report.gpu ? report.gpu.renderer : null}`);
  stdout(`[air-perf] timing p50(ms): bootPrewarm=${fmt(t.bootPrewarmMs)} mount=${fmt(t.mountMs)} firstFrame=${fmt(t.firstFrameMs)}`);
  stdout(`[air-perf] phase p50(ms): frame=${fmt(t.frameMs)} layout=${fmt(t.layoutMs)} plan=${fmt(t.planMs)} glUpload=${fmt(t.glUploadMs)} draw=${fmt(t.drawMs)} backdrop=${fmt(t.backdropMs)} wallToSettled=${fmt(t.wallToSettled)}`);
  if (report.abbaPlan) {
    stdout(`[air-perf] abbaPlan (plan only in this CLI; comparison not run) valid=${report.abbaPlan.valid} pairs=${report.abbaPlan.pairs} order=${JSON.stringify(report.abbaPlan.order)}`);
  }
  const clickSummary = s.interaction && s.interaction.clickToNextPaintMs ? s.interaction.clickToNextPaintMs : null;
  const frameSummary = s.frameStats || null;
  stdout(`[air-perf] frame p50/p95(ms)=${frameSummary ? fmt(frameSummary) : 'null'}/${frameSummary && frameSummary.p95 !== null ? Number(frameSummary.p95).toFixed(3) : 'null'} clickToNextPaint p50/p95(ms)=${clickSummary ? fmt(clickSummary) : 'null'}/${clickSummary && clickSummary.p95 !== null ? Number(clickSummary.p95).toFixed(3) : 'null'}`);
  if (Array.isArray(report.windowValidReasons) && report.windowValidReasons.length > 0) {
    stdout(`[air-perf] windowValidReasons=${JSON.stringify(report.windowValidReasons)}`);
  }

  if (args.requireValidWindow && report.windowValid !== true) {
    return AIR_PERF_CLI_EXIT.INVALID_WINDOW_OR_RUN_FAILURE;
  }
  return AIR_PERF_CLI_EXIT.OK;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`[air-perf] fatal: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
