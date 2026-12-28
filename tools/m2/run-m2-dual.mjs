#!/usr/bin/env node
// M2 real-game Chrome dual-run capture orchestrator (M265).
//
// Discipline (audit AGENTS.md §5A + mission instructions):
//  - NEVER starts a local browser. Chromium runs ONLY on audit-tencent
//    inside `audit-with-browser-lock` (AUDIT_BROWSER_LOCK_TIMEOUT_SEC=1800).
//  - Remote work happens in a `mktemp -d` directory removed in `finally`.
//  - No token is ever printed or persisted; ssh uses BatchMode alias only.
//  - Outputs are gitignored reference artifacts under out/m265-m2-dom-p0/
//    (JSON + Markdown). This tool NEVER writes reports/.
//  - Game site/ trees are read-only inputs copied into the remote temp dir.
//
// Usage:
//   node tools/m2/run-m2-dual.mjs [--games clash-royale,boxhead]
//     [--out-dir out/m265-m2-dom-p0] [--games-root <dir>]
//     [--ignore-rects] [--step-timeout-ms 20000]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildM2InitScript, assertBundleSelfContained } from './bundle.mjs';
import { snapshotInPage } from './snapshot.mjs';
import { M2_GAMES, M2_VIEWPORT, GAME_ENTRY, GAME_GENERIC_SELECTORS, getGameSteps, getGameProbes, assertValidSteps } from './trajectories.mjs';
import { buildDualRunReport, renderMarkdownReport } from './compare.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// M361: the M356 page-error collector (imported dynamically by
// remote-worker.mjs) pulls this transitive dependency closure. The remote
// worker stays flat at the temp-dir root (./bridge-verdict.mjs and
// ./settle-wait.mjs remain flat imports) while the collector tree is staged
// under tools/ and src/ so its relative imports (`./pageerror-formal.mjs`,
// `../m1/formal-gate-schema.mjs`, `../../src/perf-gate/evaluator.mjs`) resolve
// unchanged. remote-worker tries ./pageerror-collect.mjs first (repo layout)
// then ./tools/m2/pageerror-collect.mjs (remote staging layout).
export const M2_PAGEERROR_COLLECTOR_STAGING_FILES = Object.freeze([
  'tools/m2/pageerror-collect.mjs',
  'tools/m2/pageerror-formal.mjs',
  'tools/m2/formal-gate-schema.mjs',
  'tools/m2/trajectories.mjs',
  'tools/m1/formal-gate-schema.mjs',
  'tools/m1/boot-prewarm-disclosure.mjs',
  'tools/mountir/boot-prewarm-manifest.mjs',
  'src/perf-gate/evaluator.mjs',
  'src/perf-gate/window-validator.mjs',
]);

export function copyPageErrorCollectorStagingFiles(destRoot, sourceRoot = AUDIT_ROOT) {
  const copied = [];
  for (const rel of M2_PAGEERROR_COLLECTOR_STAGING_FILES) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(destRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push(rel);
  }
  return copied;
}

const READY_SELECTOR = Object.freeze({
  'clash-royale': '#screen-title',
  boxhead: '#scr-title',
  'metro-dash': '#start-overlay',
  'fruit-ninja': '#screen-start',
  'brick-breaker': '#screen-title',
  'crossy-road': '#menu',
  'flippy-knife': '#screen-start',
  'sheep-sheep': '#menu',
  'random-dice': '#ui',
});

const SCREEN_SELECTORS = Object.freeze({
  'clash-royale': Object.freeze(['#screen-title', '#screen-deck', '#screen-battle', '#screen-help', '#loading']),
  boxhead: Object.freeze(['#scr-title', '#scr-play', '#m-help', '#m-settings', '#m-scores', '#m-confirm', '#pause']),
  'metro-dash': Object.freeze(['#start-overlay', '#pause-overlay', '#over-overlay', '#hud']),
  'fruit-ninja': Object.freeze(['#screen-start', '#screen-pause', '#screen-over', '#hud']),
  'brick-breaker': Object.freeze(['#screen-title', '#screen-level', '#screen-pause', '#screen-help', '#hud']),
  'crossy-road': Object.freeze(['#menu', '#tutorial', '#pause', '#over']),
  'flippy-knife': Object.freeze(['#screen-start', '#screen-shop', '#screen-pause', '#screen-over', '#hud']),
  'sheep-sheep': Object.freeze(['#menu', '#tutorial', '#help', '#pause', '#result', '#play-ui']),
  'random-dice': Object.freeze(['#ui', '#stage']),
});

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    games: M2_GAMES.slice(),
    gamesRoot: undefined,
    outDir: path.join(AUDIT_ROOT, 'out', 'm265-m2-dom-p0'),
    ignoreRects: false,
    stepTimeoutMs: 20000,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const take = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--games') {
      opts.games = take().split(',').map((s) => s.trim()).filter(Boolean);
      for (const g of opts.games) {
        if (!M2_GAMES.includes(g)) throw new Error(`Unsupported game ${g} (supported: ${M2_GAMES.join(', ')})`);
      }
    } else if (flag === '--games-root') opts.gamesRoot = path.resolve(take());
    else if (flag === '--out-dir') opts.outDir = path.resolve(take());
    else if (flag === '--ignore-rects') opts.ignoreRects = true;
    else if (flag === '--step-timeout-ms') opts.stepTimeoutMs = Math.max(1000, Number(take()));
    else throw new Error(`Unknown argument: ${raw}`);
  }
  if (!opts.games.length) throw new Error('--games must list at least one game');
  return opts;
}

export function resolveGamesRoot(explicit, cwd = process.cwd()) {
  const candidates = [];
  if (explicit) candidates.push({ p: path.resolve(cwd, explicit), label: 'cli --games-root' });
  if (process.env.AUDIT_GAMES_ROOT) candidates.push({ p: path.resolve(process.env.AUDIT_GAMES_ROOT), label: 'env AUDIT_GAMES_ROOT' });
  candidates.push({ p: path.resolve(AUDIT_ROOT, '..', 'games'), label: 'sibling ../games' });
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(AUDIT_ROOT), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (common) candidates.push({ p: path.join(path.dirname(common), 'games'), label: 'git-common-dir parent/games' });
  } catch { /* fall through to error below */ }
  const tried = [];
  for (const c of candidates) {
    const ok = M2_GAMES.every((id) => fs.existsSync(path.join(c.p, id, 'lowpoly.json')));
    tried.push(`- [${c.label}] ${c.p} marker=${ok ? 'ok' : 'missing lowpoly.json'}`);
    if (ok) return c.p;
  }
  throw new Error(`Unable to resolve games root. Tried:\n${tried.join('\n')}`);
}

export function gameSiteDir(gamesRoot, gameId) {
  const dir = path.join(gamesRoot, gameId, 'site');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Missing built site directory (read-only input, never built here): ${dir}`);
  }
  return dir;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.mkdirSync(path.dirname(d), { recursive: true }) || fs.copyFileSync(s, d);
  }
}

// Git Bash / MSYS tar treats `C:\...` as a remote host:path. Convert
// Windows absolute paths to MSYS form (/c/...) and disable remote-file
// semantics so local tarballs pack correctly on this host.
function toMsysPath(p) {
  const posix = String(p).replace(/\\/g, '/');
  const m = posix.match(/^([A-Za-z]):\/(.*)$/);
  if (m) return '/' + m[1].toLowerCase() + '/' + m[2];
  return posix;
}

function shellQuote(p) {
  return "'" + String(p).replace(/'/g, "'\\''") + "'";
}

// Merge the per-arm files the remote worker persists incrementally
// (<raw>.arms/<game>__<arm>.json, atomic tmp+rename) into the raw.json
// shape { traces } when the worker was hard-killed before its single
// end-of-run write. Ordering is the sweep order (games as declared x
// native/native-again/bridge-guard) so a partial fetch compares
// exactly like a completed one; environment.partial is still derived
// downstream from completedArmCount < totalArms. Pure: inputs are
// { filename, trace } pairs in any order, unreadable entries skipped.
export function mergeArmFiles(entries, { games = M2_GAMES } = {}) {
  const byKey = new Map();
  for (const e of entries || []) {
    const t = e && e.trace;
    if (!t || !t.gameId || !t.arm) continue;
    byKey.set(`${t.gameId}::${t.arm}`, t);
  }
  const traces = [];
  for (const gameId of games) {
    for (const arm of ['native', 'native-again', 'bridge-guard']) {
      const t = byKey.get(`${gameId}::${arm}`);
      if (t) traces.push(t);
    }
  }
  return { traces };
}

export function buildRemotePayload({ games, sitesRemote, bundleScript, snapshotScriptFnSource, stepTimeoutMs, serverUrl = '' }) {
  return {
    games: games.map((id) => ({
      id,
      entry: GAME_ENTRY[id],
      readySelector: READY_SELECTOR[id] || '',
      steps: getGameSteps(id),
      probes: getGameProbes(id),
      screenSelectors: SCREEN_SELECTORS[id] || [],
      genericSelectors: GAME_GENERIC_SELECTORS[id] || [],
    })),
    sites: sitesRemote,
    bundleScript,
    snapshotScript: snapshotScriptFnSource,
    stepTimeoutMs,
    viewport: M2_VIEWPORT,
    serverUrl,
    chromePath: '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome',
  };
}

export function runRemoteDualRun({ outDir, gamesRoot, games, ignoreRects, stepTimeoutMs, onLog = console.error }) {
  const bundleScript = buildM2InitScript(AUDIT_ROOT);
  assertBundleSelfContained(bundleScript);
  const snapshotScriptFnSource = String(snapshotInPage);
  for (const id of games) assertValidSteps(id, getGameSteps(id));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-dual-local-'));
  let remoteTmpDir = null;
  // Orchestrator start time (staging begins). The browser-lock window
  // itself starts later, when audit-with-browser-lock acquires the
  // lock on the remote host; that real acquired timestamp is only
  // visible in the remote lock tool's own log line ([browser-lock]
  // acquired ...), which this orchestrator inherits on stderr. Do not
  // label this value as the lock window start (M265 review P2-4).
  const orchestratorStartedAt = new Date();
  try {
    const sitesLocal = {};
    const sitesRemote = {};
    for (const id of games) {
      const siteDir = gameSiteDir(gamesRoot, id);
      const localCopy = path.join(tmpRoot, 'sites', id);
      copyTree(siteDir, localCopy);
      sitesLocal[id] = localCopy;
    }

    const mk = execFileSync('ssh', [
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'audit-tencent',
      'mktemp -d /tmp/m2-dual-XXXXXX',
    ], { encoding: 'utf8', timeout: 30000 }).trim();
    if (!/^\/tmp\/m2-dual-[A-Za-z0-9]+$/.test(mk)) throw new Error(`Unexpected remote mktemp dir: ${mk}`);
    remoteTmpDir = mk;
    onLog(`[m2-dual] remote temp dir: ${remoteTmpDir}`);

    for (const id of games) sitesRemote[id] = `${remoteTmpDir}/sites/${id}`;

    const payload = buildRemotePayload({
      games,
      sitesRemote,
      bundleScript,
      snapshotScriptFnSource,
      stepTimeoutMs,
    });
    fs.writeFileSync(path.join(tmpRoot, 'input.json'), JSON.stringify(payload), 'utf8');
    fs.copyFileSync(path.join(HERE, 'remote-worker.mjs'), path.join(tmpRoot, 'remote-worker.mjs'));
    fs.copyFileSync(path.join(HERE, 'bridge-verdict.mjs'), path.join(tmpRoot, 'bridge-verdict.mjs'));
    // M301 A1: remote-worker imports ./settle-wait.mjs (settle +
    // infinite-pause helpers), so it must be staged next to the worker
    // exactly like bridge-verdict.mjs (the run2 ESM-not-found lesson).
    fs.copyFileSync(path.join(HERE, 'settle-wait.mjs'), path.join(tmpRoot, 'settle-wait.mjs'));
    // M361: stage the pageerror collector dependency tree (preserving the
    // tools/ and src/ relative layout) as a tarball so the worker can
    // dynamically import ./tools/m2/pageerror-collect.mjs on the remote host.
    copyPageErrorCollectorStagingFiles(tmpRoot);
    const collectorStageTgz = path.join(tmpRoot, 'collector-stage.tgz');
    const collectorTarCmd = `tar -czf ${shellQuote(toMsysPath(collectorStageTgz))} -C ${shellQuote(toMsysPath(tmpRoot))} ${M2_PAGEERROR_COLLECTOR_STAGING_FILES.map((rel) => shellQuote(rel)).join(' ')}`;
    execFileSync('bash', ['-c', collectorTarCmd], { timeout: 60000 });

    const scpArgs = ['-q', '-o', 'BatchMode=yes', path.join(tmpRoot, 'input.json'), path.join(tmpRoot, 'remote-worker.mjs'), path.join(tmpRoot, 'bridge-verdict.mjs'), path.join(tmpRoot, 'settle-wait.mjs'), collectorStageTgz];
    for (const id of games) {
      const localSite = path.join(tmpRoot, 'sites', id);
      // stage via tar-over-ssh to keep file modes and avoid per-file scp churn
      execFileSync('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', `mkdir -p '${remoteTmpDir}/sites/${id}'`], { timeout: 30000 });
      const tarPath = path.join(tmpRoot, `${id}.tgz`);
      const tarCmd = `tar -czf ${shellQuote(toMsysPath(tarPath))} -C ${shellQuote(toMsysPath(localSite))} .`;
      execFileSync('bash', ['-c', tarCmd], { timeout: 60000 });
      scpArgs.push(tarPath);
    }
    scpArgs.push(`audit-tencent:${remoteTmpDir}/`);
    execFileSync('scp', scpArgs, { stdio: ['ignore', 'inherit', 'inherit'], timeout: 180000 });

    // untar on the remote side (small, local to the temp dir)
    const untarCmd = [
      ...games.map((id) => `tar -xzf '${remoteTmpDir}/${id}.tgz' -C '${remoteTmpDir}/sites/${id}'`),
      `tar -xzf '${remoteTmpDir}/collector-stage.tgz' -C '${remoteTmpDir}'`,
    ].join(' && ');
    execFileSync('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', untarCmd], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000 });

    const remoteCmd = [
      'export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=1800',
      'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'export NODE_PATH=/opt/audit-runner-tools/node_modules',
      `audit-with-browser-lock timeout 1800 node '${remoteTmpDir}/remote-worker.mjs' '${remoteTmpDir}/input.json' '${remoteTmpDir}/raw.json'`,
    ].join(' && ');
    onLog('[m2-dual] launching remote Chromium 140 inside audit-with-browser-lock ...');
    onLog(`[m2-dual] orchestrator started (local): ${orchestratorStartedAt.toISOString()} (browser-lock acquired timestamp is printed by the remote lock tool on stderr)`);
    // Local wait must exceed lock-wait (1800s) + remote run cap (1800s):
    // a shorter local cap kills ssh while the remote worker still holds
    // the lock, orphaning the run. Allow the full queue + run window.
    // A remote timeout/kill exit is tolerated by fetching whatever the
    // worker persisted: the end-of-run raw.json when present, else the
    // per-arm files under <raw>.arms/ merged by mergeArmFiles (the
    // worker writes those incrementally, one atomic file per arm);
    // the report marks it partial via completedArmCount < totalArms.
    let remoteExit = 0;
    try {
      execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', 'audit-tencent', remoteCmd], {
        stdio: ['ignore', 'inherit', 'inherit'], timeout: 3900000,
      });
    } catch (err) {
      remoteExit = typeof err.status === 'number' ? err.status : 1;
      onLog(`[m2-dual] WARNING remote worker exited ${remoteExit}; attempting to fetch partial raw.json`);
    }
    onLog(`[m2-dual] browser lock window finished (local): ${new Date().toISOString()}`);

    // Fetch the result: end-of-run raw.json when the worker finished,
    // otherwise the incremental per-arm files (hard-kill partial).
    // Fetch failure of BOTH must still not abort before cleanup.
    let raw = null;
    try {
      execFileSync('scp', ['-q', '-O', '-o', 'BatchMode=yes', `audit-tencent:${remoteTmpDir}/raw.json`, path.join(tmpRoot, 'raw.json')], {
        stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000,
      });
      raw = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'raw.json'), 'utf8'));
    } catch (err) {
      onLog(`[m2-dual] WARNING no raw.json (${String(err && err.message ? err.message : err).slice(0, 200)}); fetching per-arm files from .arms/`);
      const armsLocal = path.join(tmpRoot, 'raw.arms');
      try {
        execFileSync('scp', ['-q', '-O', '-r', '-o', 'BatchMode=yes', `audit-tencent:${remoteTmpDir}/raw.json.arms`, armsLocal], {
          stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000,
        });
        const armEntries = [];
        for (const name of fs.readdirSync(armsLocal).filter((n) => n.endsWith('.json'))) {
          try {
            armEntries.push({ filename: name, trace: JSON.parse(fs.readFileSync(path.join(armsLocal, name), 'utf8')) });
          } catch { /* skip unreadable/half-written arm file */ }
        }
        raw = {
          startedAt: orchestratorStartedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          environment: { partial: true, fetchedFrom: '.arms per-arm files (worker hard-killed before raw.json)' },
          ...mergeArmFiles(armEntries, { games }),
        };
        onLog(`[m2-dual] merged ${raw.traces.length} arm trace(s) from per-arm files`);
      } catch (armsErr) {
        throw new Error(`no raw.json and no per-arm files fetched: ${String(armsErr && armsErr.message ? armsErr.message : armsErr).slice(0, 300)}`);
      }
    }

    const report = buildDualRunReport({
      rawTraces: raw.traces,
      environment: {
        ...(raw.environment || {}),
        localNodeVersion: process.version,
        orchestratorStartedAtLocal: orchestratorStartedAt.toISOString(),
        browserLock: 'audit-with-browser-lock (remote; acquired timestamp in remote lock log on stderr)',
        orchestrator: 'tools/m2/run-m2-dual.mjs (M265+M281)',
        remoteExitCode: remoteExit,
      },
      games,
      ignoreRects,
      // liveProbeFields omitted: buildDualRunReport defaults to the
      // union of the swept games' per-game declarations (timer-text
      // only; see trajectories.mjs GAME_LIVE_FIELDS).
    });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'm2-dom-p0-results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(outDir, 'raw-traces.json'), JSON.stringify(raw, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(outDir, 'M2-DUAL-RUN-REPORT.md'), renderMarkdownReport(report), 'utf8');
    onLog(`[m2-dual] reports written to ${outDir}`);
    onLog(`[m2-dual] bridgeMatched=${report.stats.bridgeMatchedGames}/${report.stats.games} nativeDeterministic=${report.stats.nativeDeterministicGames}/${report.stats.games} bridgePageErrors=${report.stats.bridgePageErrorsTotal}`);
    return report;
  } finally {
    if (remoteTmpDir) {
      try {
        execFileSync('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', `rm -rf '${remoteTmpDir}'`], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 30000 });
        onLog(`[m2-dual] cleaned remote temp dir ${remoteTmpDir}`);
      } catch (err) {
        onLog(`[m2-dual] WARNING failed to clean remote temp dir: ${err.message}`);
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exit(2);
  }
  if (opts.help) {
    console.log('Usage: node tools/m2/run-m2-dual.mjs [--games clash-royale,boxhead,...] [--out-dir out/m265-m2-dom-p0] [--games-root <dir>] [--ignore-rects] [--step-timeout-ms 20000]');
    process.exit(0);
  }
  try {
    const gamesRoot = resolveGamesRoot(opts.gamesRoot);
    runRemoteDualRun({ outDir: opts.outDir, gamesRoot, games: opts.games, ignoreRects: opts.ignoreRects, stepTimeoutMs: opts.stepTimeoutMs });
  } catch (err) {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  }
}
