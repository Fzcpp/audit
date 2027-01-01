import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  REPO_ROOT,
  REPORT_SCHEMA,
  WINDOW_VALID,
  WINDOW_VALID_REASONS,
  UsageError,
  validateOutDir,
  orderArms,
  parseArgs,
  formatUsage,
} from './args.mjs';
import { GAME_PLANS } from './game-plans.mjs';
import { STRESS_GAME_IDS, VIEWPORT, buildTrajectory } from './trajectories.mjs';
import { evaluateGate, GATE_SCHEMA } from './gate.mjs';
import { startStressServer } from './server.mjs';
import {
  launchChromeSession,
  killChromeTree,
  removeProfileDir,
} from './chrome-session.mjs';
import { runArm, navigateTo } from './arm-runner.mjs';
import { buildStressInitScript } from './page-scripts.mjs';
import { acquireBrowserSlot, resolveChromePath, findMainRepoRoot } from '../air-demo/run-headless.mjs';

export function defaultChromeCandidates() {
  return [
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter((x) => typeof x === 'string' && x.length > 0);
}

export function buildAdapter({ games, gamesRoot, buildDir, font, fontFallbacks }) {
  const buildScript = path.join(REPO_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
  const args = [
    '--max-old-space-size=2048',
    buildScript,
    '--games', games.join(','),
    '--games-root', gamesRoot,
    '--out-root', buildDir,
    '--engine-root', REPO_ROOT,
  ];
  const fontPath = font || 'C:/Windows/Fonts/msyh.ttc';
  if (fs.existsSync(fontPath)) args.push('--font', fontPath);
  const fallbackDefaults = fontFallbacks && fontFallbacks.length
    ? fontFallbacks
    : ['C:/Windows/Fonts/seguisym.ttf', 'C:/Windows/Fonts/arial.ttf'];
  for (const fb of fallbackDefaults) {
    if (fs.existsSync(fb)) args.push('--font-fallback', fb);
  }
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw new Error(`adapter build spawn failed: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`adapter build failed (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(-1200)}`);
  }
  return { stdout: res.stdout || '', status: res.status };
}

export function findChrome() {
  for (const candidate of defaultChromeCandidates()) {
    const resolved = resolveChromePath({ chromePath: candidate });
    if (resolved.ok) return resolved.path;
  }
  return null;
}

function isoNow() {
  return new Date().toISOString();
}

function origStartRectFromArm(origArm) {
  if (!origArm || !origArm.start || !origArm.start.lastFind) return null;
  const f = origArm.start.lastFind;
  if (f.ok !== true || !Number.isFinite(f.x) || !Number.isFinite(f.y)) return null;
  return {
    fracX: f.x / VIEWPORT.width,
    fracY: f.y / VIEWPORT.height,
    viewportW: VIEWPORT.width,
    viewportH: VIEWPORT.height,
    text: f.text || null,
  };
}

/**
 * Run the complete stress campaign and write report JSON. Returns the report.
 * Throws UsageError for guard violations (exit 2) or other Error for fatal failures.
 */
export async function runStress(opts, hooks = {}) {
  const log = typeof hooks.log === 'function' ? hooks.log : () => {};
  // Guard: out dir must not be inside reports/ (defense-in-depth; parseArgs already checks).
  const outDir = validateOutDir(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const shotsDir = path.join(outDir, 'shots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const order = orderArms(opts.order);
  const games = opts.games.slice();
  const buildDir = path.resolve(opts.buildDir);
  const gamesRoot = path.resolve(opts.gamesRoot);
  const startedAt = Date.now();
  const deadline = startedAt + (Number.isFinite(opts.maxRunMs) ? opts.maxRunMs : 240000);

  const report = {
    schema: REPORT_SCHEMA,
    gateSchema: GATE_SCHEMA,
    generatedAt: isoNow(),
    seed: opts.seed,
    windowMs: opts.windowMs,
    order,
    uncapped: opts.uncapped === true,
    windowValid: WINDOW_VALID,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    environment: {
      node: process.version,
      platform: process.platform,
      viewport: { ...VIEWPORT },
      chromeVersion: null,
      chromePath: null,
      buildDir,
      gamesRoot,
      outDir,
      adapterBuild: opts.skipBuild ? { skipped: true } : null,
    },
    games: [],
    status: 'running',
    error: null,
  };

  // Verify required inputs exist before touching Chrome.
  for (const game of games) {
    const siteDir = path.join(gamesRoot, game, 'site');
    if (!fs.existsSync(siteDir)) {
      throw new UsageError(`original game site dir missing: ${siteDir}`);
    }
    if (opts.skipBuild) {
      const idx = path.join(buildDir, game, 'index.html');
      if (!fs.existsSync(idx)) throw new UsageError(`adapter build missing for ${game}: ${idx} (omit --skip-build or pass --build-dir)`);
    }
  }
  if (!opts.skipBuild) {
    log(`building adapters: ${games.join(',')}`);
    report.environment.adapterBuild = buildAdapter({
      games,
      gamesRoot,
      buildDir,
      font: opts.font,
      fontFallbacks: opts.fontFallbacks,
    });
  }

  const chromePath = findChrome();
  if (!chromePath) throw new Error('Chrome executable not found (set CHROME env var)');
  report.environment.chromePath = chromePath;

  let mainRoot = REPO_ROOT;
  try { mainRoot = findMainRepoRoot(REPO_ROOT); } catch { /* keep repo root */ }
  const slot = await acquireBrowserSlot({
    mainRoot,
    cwd: REPO_ROOT,
    maxSlots: 2,
    slotWaitMs: 2000,
    owner: 'air-game-stress-M826',
  });
  if (!slot.ok) {
    throw new Error(`browser slot not acquired: ${slot.reason || 'unknown'}`);
  }
  report.slot = { acquired: true, slotPath: slot.slotPath || null };

  let server = null;
  let chrome = null;
  let profileDir = null;
  let fatalError = null;
  try {
    server = await startStressServer({ gamesRoot, buildDir, games });
    report.environment.serverBaseUrl = server.baseUrl;

    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-game-stress-profile-'));
    chrome = await launchChromeSession({
      chromePath,
      userDataDir: profileDir,
      uncapped: opts.uncapped === true,
      readyTimeoutMs: Math.min(30000, opts.readyTimeoutMs || 30000),
    });
    report.environment.chromeVersion = chrome.chromeVersion || null;
    const { cdp, sessionId } = chrome;
    try {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: buildStressInitScript() }, sessionId);
    } catch (err) {
      report.environment.initScriptError = String(err && err.message ? err.message : err).slice(0, 300);
    }

    for (const game of games) {
      if (Date.now() > deadline) {
        report.games.push({ game, status: 'skipped-deadline', arms: {}, gate: null });
        continue;
      }
      const plan = GAME_PLANS[game];
      const trajectory = buildTrajectory(game, { seed: opts.seed, durationMs: opts.windowMs });
      const gameEntry = {
        game,
        status: 'running',
        plan,
        trajectoryEventCount: trajectory.length,
        trajectorySample: trajectory.slice(0, 5).map((e) => ({ ...e })),
        arms: [],
        gate: null,
        errors: [],
      };
      let origStartRect = null;
      for (let runIndex = 0; runIndex < order.length; runIndex += 1) {
        const arm = order[runIndex];
        if (Date.now() > deadline) {
          gameEntry.errors.push(`deadline reached before arm ${arm} (run ${runIndex})`);
          break;
        }
        const armUrl = arm === 'orig'
          ? `${server.baseUrl}/orig/${game}/`
          : `${server.baseUrl}/audit/${game}/`;
        try {
          await navigateTo(cdp, sessionId, armUrl);
        } catch (err) {
          gameEntry.arms.push({
            runIndex,
            game, arm, enteredGameplay: false, enteredVia: null, startPosSource: null,
            metrics: {
              cpu: null, raf: null, dispatch: null, motionRatio: null, nonBlankRatio: null,
              pageErrors: null, renderedText: null, unmeasuredFields: ['navigate'],
            },
            error: `navigate: ${err && err.message ? err.message : err}`,
            selfReported: { enteredGameplay: false },
          });
          continue;
        }
        const armReport = await runArm(cdp, sessionId, {
          arm,
          game,
          runIndex,
          armRunIndex: gameEntry.arms.filter((a) => a && a.arm === arm).length,
          trajectory,
          windowMs: opts.windowMs,
          shotsDir,
          outDir,
          deadline,
          readyTimeoutMs: opts.readyTimeoutMs,
          origStartRect,
        });
        armReport.runIndex = runIndex;
        gameEntry.arms.push(armReport);
        if (arm === 'orig' && armReport.enteredGameplay && !origStartRect) {
          origStartRect = origStartRectFromArm(armReport);
        }
        log(`${game}/${arm}#${runIndex}: entered=${armReport.enteredGameplay} via=${armReport.enteredVia || 'n/a'} error=${armReport.error || 'none'}`);
      }

      const origArms = gameEntry.arms.filter((a) => a.arm === 'orig');
      const auditArms = gameEntry.arms.filter((a) => a.arm === 'audit');
      const firstOf = (list) => (list.length ? list[0] : undefined);
      gameEntry.gate = evaluateGate({ orig: firstOf(origArms), audit: firstOf(auditArms) }, {});
      gameEntry.runsGate = gameEntry.arms.map((a) => ({ runIndex: a.runIndex, arm: a.arm, enteredGameplay: a.enteredGameplay === true }));
      gameEntry.status = gameEntry.gate.equivalenceOk ? 'complete-equivalent' : 'complete-not-equivalent';
      report.games.push(gameEntry);
    }

    report.status = 'complete';
  } catch (err) {
    fatalError = err;
    report.status = 'failed';
    report.error = String(err && err.message ? err.message : err).slice(0, 1000);
  } finally {
    try { if (chrome) await chrome.close(); } catch { /* ignore */ }
    if (chrome && chrome.child && chrome.child.pid) killChromeTree(chrome.child.pid);
    try { if (server) await server.close(); } catch { /* ignore */ }
    if (profileDir) removeProfileDir(profileDir);
    try { await slot.release(); } catch { /* ignore */ }
  }

  report.finishedAt = isoNow();
  report.durationMs = Date.now() - startedAt;
  report.gateOk = report.games.length > 0 && report.games.every((g) => g.gate && g.gate.equivalenceOk === true);
  report.meaningful = report.gateOk;
  report.summary = summarizeReport(report);
  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  report.reportPath = reportPath;

  if (opts.shareDir) {
    const shareDir = validateOutDir(opts.shareDir);
    const shareShots = path.join(shareDir, 'shots');
    fs.mkdirSync(shareShots, { recursive: true });
    const copiedShots = [];
    const names = new Set();
    for (const g of (report.games || [])) {
      for (const a of (g.arms || [])) {
        for (const rel of Object.values((a && a.shots) || {})) {
          if (typeof rel === 'string') names.add(path.basename(rel));
        }
      }
    }
    for (const name of Array.from(names).sort()) {
      const src = path.join(shotsDir, name);
      if (fs.existsSync(src)) {
        const dest = path.join(shareShots, name);
        fs.copyFileSync(src, dest);
        copiedShots.push(dest);
      }
    }
    report.sharedArtifacts = {
      directory: shareDir,
      reportJson: path.join(shareDir, 'selftest-report.json'),
      shotsDir: shareShots,
      screenshotsCopied: copiedShots,
    };
    report.summary.sharedArtifacts = report.sharedArtifacts;
    const sharedJson = JSON.stringify(report, null, 2) + '\n';
    fs.writeFileSync(path.join(shareDir, 'selftest-report.json'), sharedJson);
    fs.writeFileSync(reportPath, sharedJson);
  }

  if (fatalError) throw fatalError;
  return report;
}

export function summarizeReport(report) {
  const pick = (arm) => arm ? {
    runIndex: arm.runIndex ?? null,
    enteredGameplay: arm.enteredGameplay === true,
    enteredVia: arm.enteredVia || null,
    startPosSource: arm.startPosSource || null,
    motionRatio: arm.metrics ? arm.metrics.motionRatio : null,
    nonBlankRatio: arm.metrics ? arm.metrics.nonBlankRatio : null,
    rafFps: arm.metrics && arm.metrics.raf ? arm.metrics.raf.fps : null,
    taskBusyRatio: arm.metrics && arm.metrics.cpu ? arm.metrics.cpu.taskBusyRatio : null,
    scriptRatio: arm.metrics && arm.metrics.cpu ? arm.metrics.cpu.scriptRatio : null,
    rafP50Ms: arm.metrics && arm.metrics.raf ? arm.metrics.raf.callbackDurationP50Ms : null,
    rafP95Ms: arm.metrics && arm.metrics.raf ? arm.metrics.raf.callbackDurationP95Ms : null,
    endOverlayDetected: arm.metrics ? (arm.metrics.endOverlayDetected ?? null) : null,
    windowValid: false,
  } : null;
  const games = (report.games || []).map((g) => {
    const arms = Array.isArray(g.arms) ? g.arms : [];
    const origArms = arms.filter((a) => a && a.arm === 'orig');
    const auditArms = arms.filter((a) => a && a.arm === 'audit');
    const orig = origArms.length ? origArms[0] : null;
    const audit = auditArms.length ? auditArms[0] : null;
    return {
      game: g.game,
      status: g.status,
      orig: pick(orig),
      audit: pick(audit),
      allRuns: arms.map((a) => ({ runIndex: a.runIndex ?? null, arm: a.arm, ...pick(a) })),
      equivalenceOk: !!(g.gate && g.gate.equivalenceOk === true),
      meaningful: !!(g.gate && g.gate.meaningful === true),
      meaningfulReason: g.gate ? g.gate.meaningfulReason : null,
      gateReasons: g.gate ? {
        orig: g.gate.perArm && g.gate.perArm.orig ? g.gate.perArm.orig.reasons : [],
        audit: g.gate.perArm && g.gate.perArm.audit ? g.gate.perArm.audit.reasons : [],
      } : null,
      windowValid: false,
      windowValidReasons: WINDOW_VALID_REASONS.slice(),
    };
  });
  return {
    windowValid: false,
    windowValidReasons: WINDOW_VALID_REASONS.slice(),
    gateOk: report.gateOk === true,
    meaningful: report.meaningful === true,
    games,
  };
}
