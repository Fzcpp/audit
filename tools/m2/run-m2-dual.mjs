#!/usr/bin/env node
// M2 real-game Chrome dual-run capture orchestrator (M265).
//
// Discipline (audit AGENTS.md §5A + mission instructions):
//  - NEVER starts a local browser. Chromium runs ONLY on audit-tencent
//    inside `audit-with-browser-lock` (AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900).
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
import { M2_GAMES, M2_VIEWPORT, GAME_ENTRY, getGameSteps, getGameProbes, assertValidSteps } from './trajectories.mjs';
import { buildDualRunReport, renderMarkdownReport } from './compare.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

const READY_SELECTOR = Object.freeze({
  'clash-royale': '#screen-title',
  boxhead: '#scr-title',
});

const SCREEN_SELECTORS = Object.freeze({
  'clash-royale': Object.freeze(['#screen-title', '#screen-deck', '#screen-battle', '#screen-help', '#loading']),
  boxhead: Object.freeze(['#scr-title', '#scr-play', '#m-help', '#m-settings', '#m-scores', '#m-confirm', '#pause']),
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

export function buildRemotePayload({ games, sitesRemote, bundleScript, snapshotScriptFnSource, stepTimeoutMs, serverUrl = '' }) {
  return {
    games: games.map((id) => ({
      id,
      entry: GAME_ENTRY[id],
      readySelector: READY_SELECTOR[id] || '',
      steps: getGameSteps(id),
      probes: getGameProbes(id),
      screenSelectors: SCREEN_SELECTORS[id] || [],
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

    const scpArgs = ['-q', '-o', 'BatchMode=yes', path.join(tmpRoot, 'input.json'), path.join(tmpRoot, 'remote-worker.mjs'), path.join(tmpRoot, 'bridge-verdict.mjs')];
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
    const untarCmd = games.map((id) => `tar -xzf '${remoteTmpDir}/${id}.tgz' -C '${remoteTmpDir}/sites/${id}'`).join(' && ');
    execFileSync('ssh', ['-o', 'BatchMode=yes', 'audit-tencent', untarCmd], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000 });

    const remoteCmd = [
      'export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900',
      'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
      'export NODE_PATH=/opt/audit-runner-tools/node_modules',
      `audit-with-browser-lock timeout 900 node '${remoteTmpDir}/remote-worker.mjs' '${remoteTmpDir}/input.json' '${remoteTmpDir}/raw.json'`,
    ].join(' && ');
    onLog('[m2-dual] launching remote Chromium 140 inside audit-with-browser-lock ...');
    onLog(`[m2-dual] orchestrator started (local): ${orchestratorStartedAt.toISOString()} (browser-lock acquired timestamp is printed by the remote lock tool on stderr)`);
    // Local wait must exceed lock-wait (900s) + remote run cap (900s):
    // a 900s local cap kills ssh while the remote worker still holds the
    // lock, orphaning the run. Allow the full queue + run window.
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', 'audit-tencent', remoteCmd], {
      stdio: ['ignore', 'inherit', 'inherit'], timeout: 1800000,
    });
    onLog(`[m2-dual] browser lock window finished (local): ${new Date().toISOString()}`);

    execFileSync('scp', ['-q', '-o', 'BatchMode=yes', `audit-tencent:${remoteTmpDir}/raw.json`, path.join(tmpRoot, 'raw.json')], {
      stdio: ['ignore', 'inherit', 'inherit'], timeout: 120000,
    });
    const raw = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'raw.json'), 'utf8'));

    const report = buildDualRunReport({
      rawTraces: raw.traces,
      environment: {
        ...(raw.environment || {}),
        localNodeVersion: process.version,
        orchestratorStartedAtLocal: orchestratorStartedAt.toISOString(),
        browserLock: 'audit-with-browser-lock (remote; acquired timestamp in remote lock log on stderr)',
        orchestrator: 'tools/m2/run-m2-dual.mjs (M265)',
      },
      games,
      ignoreRects,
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
    console.log('Usage: node tools/m2/run-m2-dual.mjs [--games clash-royale,boxhead] [--out-dir out/m265-m2-dom-p0] [--games-root <dir>] [--ignore-rects] [--step-timeout-ms 20000]');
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
