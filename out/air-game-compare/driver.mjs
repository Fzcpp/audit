#!/usr/bin/env node
// M1496 AIR-only 18-cell gameplay comparison vs frozen original goldens.
// Scratch driver (gitignored under audit/out/air-game-compare/). Never edits
// tracked files. Chrome is launched ONLY via captureAirSampleScreenshot in
// --run mode, strictly one entry (one Chrome) at a time, only after the
// M1485 gate passes on disk and in git history.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as captureMod from '../../tools/air-visual-diff/capture.mjs';
import { computeVisualDiff } from '../../tools/air-visual-diff/diff.mjs';
import { runSample } from '../../tools/air-sample-runner/run-sample.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '..', '..', '..');
const MAIN_ROOT = 'D:/Projects2027/lowpoly-game';
const GAMES_ROOT = path.join(MAIN_ROOT, 'games');
const GOLDEN_ROOT = path.join(MAIN_ROOT, '.team', 'ref-artifacts', 'phaseA-gameplay-goldens');
const GOLDEN_MANIFEST = path.join(GOLDEN_ROOT, 'manifest.json');
const EVIDENCE_DIR = path.join(MAIN_ROOT, '.team', 'ref-artifacts', 'phaseA-air-only-vs-goldens');
const TEAM_DIR = path.join(MAIN_ROOT, '.team');
const RAW_ROOT = path.join(HERE, 'raw');
const ANALYSIS_PATH = path.join(HERE, 'visual-analysis.json');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const M1485_BRANCH = 'feat/air-frozen-clock-post-steps-pump-alignme';
const BASE_REF = 'tower-base-20261224';
const VIRTUAL_SEED = 1000;
const VIRTUAL_STEP_MS = 16;
const LABELS = { windowValid: false, perfClaim: false };

const { captureAirSampleScreenshot } = captureMod;
const buildAirArmOptions = typeof captureMod.buildAirArmOptions === 'function' ? captureMod.buildAirArmOptions : null;
const DEFAULT_ATTEMPT_HARD_CAP_MS = 480000;

let lastErrorPartial = null;
let attemptHardCapMs = DEFAULT_ATTEMPT_HARD_CAP_MS;

function safeJsonSlice(value, maxLen) {
  if (value === null || value === undefined) return null;
  let text;
  try { text = JSON.stringify(value); } catch { text = String(value); }
  if (typeof text !== 'string') text = String(value);
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function buildRunSampleFn(timeouts) {
  return async (runnerOpts, deps) => {
    const merged = { ...(runnerOpts || {}) };
    if (timeouts.timeoutMs !== undefined) merged.timeoutMs = timeouts.timeoutMs;
    if (timeouts.stepsTimeoutMs !== undefined) merged.stepsTimeoutMs = timeouts.stepsTimeoutMs;
    if (timeouts.cdpTimeoutMs !== undefined) merged.cdpTimeoutMs = timeouts.cdpTimeoutMs;
    for (const key of ['chromePath', 'reportPath', 'screenshotPath', 'outDir']) {
      if (timeouts[key] !== undefined && merged[key] === undefined) merged[key] = timeouts[key];
    }
    lastErrorPartial = null;
    try {
      return await runSample(merged, deps);
    } catch (err) {
      const partial = err && err.partial && typeof err.partial === 'object' ? err.partial : null;
      lastErrorPartial = {
        message: String(err && err.message ? err.message : err),
        code: err && err.code ? String(err.code) : null,
        stderrTail: partial && typeof partial.stderrTail === 'string' ? partial.stderrTail.slice(-2000) : null,
        timedOut: partial ? partial.timedOut === true : null,
        stepsTimedOut: partial ? partial.stepsTimedOut === true : null,
        sample: partial ? safeJsonSlice(partial.sample, 4000) : null,
        probe: partial ? safeJsonSlice(partial.probe, 2000) : null,
        steps: partial && Array.isArray(partial.steps) ? partial.steps.slice(0, 20) : null,
        frozenTimeline: partial ? safeJsonSlice(partial.frozenTimeline, 2000) : null,
        screenshot: partial && partial.screenshot
          ? {
            present: partial.screenshot.present === true,
            byteLength: partial.screenshot.byteLength ?? null,
            errors: Array.isArray(partial.screenshot.errors) ? partial.screenshot.errors.slice(0, 8) : [],
          }
          : null,
        screenshotBytes: partial && partial.screenshotBytes ? partial.screenshotBytes.byteLength : null,
        consoleMessages: partial && Array.isArray(partial.consoleMessages) ? partial.consoleMessages.slice(0, 10) : null,
        pageErrors: partial && Array.isArray(partial.pageErrors) ? partial.pageErrors.slice(0, 10) : null,
        chromeVersion: partial ? partial.chromeVersion || null : null,
        profileCleanupPath: partial ? partial.profileCleanupPath || null : null,
      };
      throw err;
    }
  };
}

function cleanupOrphanAirChrome() {
  const script = [
    '$procs = @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | Where-Object { $_.CommandLine -and $_.CommandLine -like \'*air-sample-runner-*\' });',
    '$killed = @();',
    'foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $killed += [string]$p.ProcessId } catch { } }',
    'Write-Output ("MATCHED=" + $procs.Count + " KILLED=" + ($killed -join ","))',
  ].join(' ');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 30000,
    }).trim();
    return { ok: true, output: out };
  } catch (err) {
    return { ok: false, output: String(err && err.message ? err.message : err) };
  }
}

function sweepDeadSlotLocks() {
  const dir = path.join(TEAM_DIR, 'slots');
  const result = { renamedDead: [], keptLive: [], skipped: [], releasedUntouched: 0 };
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return result; }
  for (const f of files) {
    if (f === 'README.md') continue;
    if (f.startsWith('released-')) { result.releasedUntouched += 1; continue; }
    const m = /^slot-(.+)-(\d+)-(\d+)\.lock$/.exec(f);
    if (!m) { result.skipped.push(f); continue; }
    const pid = Number(m[2]);
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (err) { alive = Boolean(err && err.code === 'EPERM'); }
    if (alive) { result.keptLive.push(f); continue; }
    try {
      fs.renameSync(path.join(dir, f), path.join(dir, `released-${f}-${Date.now()}`));
      result.renamedDead.push(f);
    } catch {
      result.skipped.push(f);
    }
  }
  return result;
}

async function recoverChromeAndSlots() {
  const cleanup = cleanupOrphanAirChrome();
  const zero = await waitChromeZero(20000);
  const slots = sweepDeadSlotLocks();
  return { cleanup, chromeZero: zero.ok, chromeCount: zero.count, slots };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(n, digits) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pngDims(buf) {
  if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) throw new Error('not a PNG (missing IHDR)');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function safeIdFor(entry) {
  return `${entry.gameId}__${entry.viewportKey}__${entry.screenKey}`;
}

function rawDirFor(entry) {
  return path.join(RAW_ROOT, safeIdFor(entry));
}

function chromeCount() {
  try {
    const script = '$p = @(Get-Process chrome -ErrorAction SilentlyContinue); $p.Count';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 25000,
    }).trim();
    const n = Number.parseInt(out, 10);
    return Number.isFinite(n) ? n : -1;
  } catch (err) {
    return -1;
  }
}

async function waitChromeZero(maxMs = 10000) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const c = chromeCount();
    if (c === 0) return { ok: true, count: 0 };
    if (Date.now() >= deadline) return { ok: false, count: c };
    await sleep(500);
  }
}

function scanTeamState() {
  const chromeLock = fs.existsSync(path.join(TEAM_DIR, 'chrome.lock'));
  const perfActive = fs.existsSync(path.join(TEAM_DIR, 'air-perf-active'));
  const slotsDir = path.join(TEAM_DIR, 'slots');
  let activeSlots = [];
  let releasedSlots = 0;
  let otherSlots = [];
  try {
    for (const f of fs.readdirSync(slotsDir)) {
      if (f === 'README.md') continue;
      if (f.startsWith('released-')) releasedSlots += 1;
      else if (f.startsWith('slot-')) activeSlots.push(f);
      else otherSlots.push(f);
    }
  } catch {
    // slots dir absent
  }
  return { chromeLock, perfActive, activeSlots, releasedSlots, otherSlots };
}

function git(args) {
  return execFileSync('git', ['-C', WORKTREE, ...args], { encoding: 'utf8', timeout: 20000 }).trim();
}

function m1485Gate() {
  const gate = {
    buildAirArmOptionsExported: buildAirArmOptions !== null,
    diskMarkers: {},
    git: {},
    ok: false,
    reasons: [],
  };
  const capSrc = fs.readFileSync(path.join(WORKTREE, 'audit', 'tools', 'air-visual-diff', 'capture.mjs'), 'utf8');
  const rsSrc = fs.readFileSync(path.join(WORKTREE, 'audit', 'tools', 'air-sample-runner', 'run-sample.mjs'), 'utf8');
  const bootSrc = fs.readFileSync(path.join(WORKTREE, 'audit', 'tools', 'air-sample-runner', 'browser-boot.mjs'), 'utf8');
  const clockSrc = fs.readFileSync(path.join(WORKTREE, 'audit', 'tools', 'air-sample-runner', 'step-clock.mjs'), 'utf8');
  gate.diskMarkers = {
    captureBuildAirArmOptions: capSrc.includes('export function buildAirArmOptions'),
    captureCallsBuildAirArmOptions: capSrc.includes('const armOpts = buildAirArmOptions(opts)'),
    runSampleResolveFrozenTimeline: rsSrc.includes('export function resolveFrozenTimelineOptions'),
    runSamplePostStepsPump: rsSrc.includes('postStepsVirtualTarget'),
    bootPumpHook: bootSrc.includes('__airSamplePumpFrozen'),
    clockPlanner: clockSrc.includes('export function planFrozenStepsTimeline'),
  };
  try {
    const head = git(['rev-parse', 'HEAD']);
    const base = git(['rev-parse', BASE_REF]);
    const m1485Tip = git(['rev-parse', M1485_BRANCH]);
    let headHasM1485 = false;
    try {
      execFileSync('git', ['-C', WORKTREE, 'merge-base', '--is-ancestor', m1485Tip, 'HEAD'], { timeout: 20000 });
      headHasM1485 = true;
    } catch {
      headHasM1485 = false;
    }
    let baseHasM1485 = false;
    try {
      execFileSync('git', ['-C', WORKTREE, 'merge-base', '--is-ancestor', m1485Tip, BASE_REF], { timeout: 20000 });
      baseHasM1485 = true;
    } catch {
      baseHasM1485 = false;
    }
    gate.git = { head, base, m1485Tip, headHasM1485, baseHasM1485 };
  } catch (err) {
    gate.git = { error: String(err && err.message ? err.message : err) };
  }
  const markersOk = Object.values(gate.diskMarkers).every(Boolean);
  const gitOk = gate.git.headHasM1485 === true || gate.git.baseHasM1485 === true;
  gate.ok = markersOk && gitOk;
  if (!markersOk) gate.reasons.push('M1485 disk markers missing (capture/run-sample/browser-boot/step-clock)');
  if (!gitOk) gate.reasons.push('M1485 commit not an ancestor of worktree HEAD (rebase onto tower-base first)');
  return gate;
}

function loadManifest() {
  const manifest = JSON.parse(fs.readFileSync(GOLDEN_MANIFEST, 'utf8'));
  const out = [];
  for (const entry of manifest.entries) {
    const metaPath = path.join(entry.goldenDir, 'capture-meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const origPath = path.join(entry.goldenDir, 'orig.png');
    const origBuf = fs.readFileSync(origPath);
    const sha = sha256Hex(origBuf);
    const dims = pngDims(origBuf);
    const checks = {
      origExists: true,
      origSha256: sha,
      origShaMatch: sha === entry.origSha256 && sha === meta.origSha256,
      dims,
      dimsMatch: dims.width === entry.viewport.width && dims.height === entry.viewport.height,
      stepsEqualMeta: JSON.stringify(entry.steps) === JSON.stringify(meta.steps),
      metaFrozenClockMs: meta.frozenClockMs,
      metaVirtualStepMs: meta.virtualStepMs,
      metaAdvanceMs: meta.advanceMs,
      metaStepsVirtualPumpMs: meta.stepsVirtualPumpMs,
      metaOrigFinalVirtualMs: meta.origFinalVirtualMs,
      metaModeExpect: meta.modeExpect,
      metaHoverVariant: meta.hoverVariant || null,
      metaOrigStepsPass: meta.origStepsPass === true,
      siteNonEmpty: (() => {
        try {
          return fs.readdirSync(path.join(GAMES_ROOT, entry.gameId, 'site')).length > 0;
        } catch {
          return false;
        }
      })(),
    };
    out.push({ entry, meta, metaPath, origPath, checks });
  }
  return { manifest, entries: out };
}

function buildEntryOptions(entry, meta, rawDir) {
  const slow3d = ['clash-royale', 'random-dice', 'boxhead', 'crossy-road', 'flippy-knife', 'sheep-sheep'].includes(entry.gameId);
  return {
    gameId: entry.gameId,
    gamesRoot: GAMES_ROOT,
    width: entry.viewport.width,
    height: entry.viewport.height,
    dpr: entry.viewport.dpr,
    systemFonts: true,
    standalone: true,
    embedded: false,
    frozenClockMs: meta.frozenClockMs ?? VIRTUAL_SEED,
    virtualStepMs: meta.virtualStepMs ?? VIRTUAL_STEP_MS,
    advanceMs: meta.advanceMs,
    steps: meta.steps,
    timeoutMs: 240000,
    stepsTimeoutMs: slow3d ? 180000 : 120000,
    cdpTimeoutMs: 120000,
    chromePath: CHROME,
    reportPath: path.join(rawDir, 'report.json'),
    screenshotPath: path.join(rawDir, 'air.png'),
    outDir: rawDir,
  };
}

function planEntryOptions(entry, meta, rawDir) {
  const options = buildEntryOptions(entry, meta, rawDir);
  if (!buildAirArmOptions) {
    return { options, arm: null, armError: 'buildAirArmOptions missing (pre-M1485 capture.mjs)' };
  }
  try {
    const arm = buildAirArmOptions(options);
    return {
      options,
      arm: {
        minGameAgeMs: arm.minGameAgeMs,
        preStepsMinGameAgeMs: arm.preStepsMinGameAgeMs,
        postStepsVirtualTarget: arm.postStepsVirtualTarget,
        virtualTimeline: arm.virtualTimeline,
      },
      armError: null,
    };
  } catch (err) {
    return { options, arm: null, armError: String(err && err.message ? err.message : err) };
  }
}

function extractReportSummary(report) {
  if (!report || typeof report !== 'object') return null;
  const rt = report.runtimeErrors && typeof report.runtimeErrors === 'object' ? report.runtimeErrors : {};
  const diag = report.diagnostics && typeof report.diagnostics === 'object' ? report.diagnostics : {};
  const tl = report.frozenTimeline && typeof report.frozenTimeline === 'object' ? report.frozenTimeline : null;
  const stepsList = report.steps && Array.isArray(report.steps.list) ? report.steps.list : null;
  return {
    pass: report.pass === true,
    stepsPass: report.stepsPass === undefined ? null : report.stepsPass,
    stepsTimedOut: report.steps && typeof report.steps === 'object' ? report.steps.timedOut === true : null,
    steps: stepsList
      ? stepsList.map((s) => ({
        index: s.index,
        type: s.type,
        ok: s.ok === true,
        error: s.error || null,
        detail: s.detail || null,
        elapsedMs: s.elapsedMs,
      }))
      : null,
    screenshot: report.screenshot
      ? {
        present: report.screenshot.present === true,
        byteLength: report.screenshot.byteLength ?? null,
        via: report.screenshot.via || null,
        settleStable: report.screenshot.settleStable,
        settlePolls: report.screenshot.settlePolls ?? null,
        errors: Array.isArray(report.screenshot.errors) ? report.screenshot.errors.slice(0, 5) : [],
      }
      : null,
    runtimeErrors: {
      count: rt.count ?? null,
      webhostErrorCount: rt.webhostErrorCount ?? null,
      errors: Array.isArray(rt.errors) ? rt.errors.slice(0, 5) : [],
    },
    diagnostics: {
      present: diag.present === true,
      mode: diag.mode || null,
      errorCount: diag.errorCount ?? null,
      errors: Array.isArray(diag.errors) ? diag.errors.slice(0, 5) : null,
      scripts: diag.scripts || null,
      frameCount: diag.frameCount ?? null,
      renderedFrames: diag.renderedFrames ?? null,
      renderCalls: diag.renderCalls ?? null,
      sharedGlFrames: diag.sharedGlFrames ?? null,
      sharedGlPresentedFrames: diag.sharedGlPresentedFrames ?? null,
      presentedFrames: diag.presentedFrames ?? null,
      presentCalls: diag.presentCalls ?? null,
      presentSkipped: diag.presentSkipped ?? null,
      presentErrors: diag.presentErrors ?? null,
      compositeCalls: diag.compositeCalls ?? null,
      compositeSnapshotCalls: diag.compositeSnapshotCalls ?? null,
      gameAgeMs: diag.gameAgeMs ?? null,
      minGameAgeMs: diag.minGameAgeMs ?? null,
    },
    zeroDom: report.zeroDom ? { pass: report.zeroDom.pass === true, reasons: report.zeroDom.reasons || [] } : null,
    console: report.console
      ? {
        consoleErrorCount: report.console.consoleErrorCount ?? null,
        pageErrorCount: report.console.pageErrorCount ?? null,
        consoleErrors: Array.isArray(report.console.consoleErrors) ? report.console.consoleErrors.slice(0, 5) : [],
        pageErrors: Array.isArray(report.console.pageErrors) ? report.console.pageErrors.slice(0, 5) : [],
      }
      : null,
    frozenTimeline: tl,
    frozenClockMs: report.frozenClockMs ?? null,
    embedded: report.embedded ?? null,
    minGameAgeMs: report.minGameAgeMs ?? null,
    gameAgeMs: report.gameAgeMs ?? null,
    settleMs: report.settleMs ?? null,
    runnerConfig: report.runnerConfig
      ? {
        cdpTimeoutMs: report.runnerConfig.cdpTimeoutMs ?? null,
        frozenClockMs: report.runnerConfig.frozenClockMs ?? null,
        minGameAgeMs: report.runnerConfig.minGameAgeMs ?? null,
        embedded: report.runnerConfig.embedded ?? null,
        settleMs: report.runnerConfig.settleMs ?? null,
      }
      : null,
    failedChecks: Array.isArray(report.failedChecks) ? report.failedChecks : [],
    reasons: Array.isArray(report.reasons) ? report.reasons.slice(0, 12) : [],
    timedOut: report.timedOut === true,
    sampleError: report.sampleError || null,
    chromeVersion: report.chromeVersion || null,
  };
}

function diffEntry(origPath, airPath) {
  const origBuf = new Uint8Array(fs.readFileSync(origPath));
  const airBuf = new Uint8Array(fs.readFileSync(airPath));
  const d0 = computeVisualDiff(origBuf, airBuf, { tolerance: 0 });
  const d24 = computeVisualDiff(origBuf, airBuf, { tolerance: 24 });
  const mapRegion = (t) => ({
    x: t.x,
    y: t.y,
    width: t.width,
    height: t.height,
    diffRatioPct: round(t.diffRatio * 100, 2),
    inkMass: round(t.inkMass, 5),
    maxChannelDiff: t.maxChannelDiff,
  });
  return {
    width: d0.width,
    height: d0.height,
    tol24Pct: round(d24.diffRatio * 100, 4),
    diffRatioZeroPct: round(d0.diffRatio * 100, 4),
    meanAbs: round(d0.meanAbsDiff, 4),
    inkMass: round(d0.inkMass, 6),
    maxChannelDiff: d0.maxChannelDiff,
    diffBoundingBox: d0.diffBoundingBox,
    topRegions: Array.isArray(d0.topRegions) ? d0.topRegions.slice(0, 8).map(mapRegion) : [],
    tol24TopRegions: Array.isArray(d24.topRegions) ? d24.topRegions.slice(0, 8).map(mapRegion) : [],
  };
}

function isHarnessFailure(result) {
  if (!result) return true;
  const rep = result.report;
  if (!rep || typeof rep !== 'object') return true;
  const rt = rep.runtimeErrors && typeof rep.runtimeErrors === 'object' ? rep.runtimeErrors : {};
  if ((rt.count || 0) > 0 || (rt.webhostErrorCount || 0) > 0) return false;
  const pc = rep.console && typeof rep.console === 'object' ? rep.console : {};
  if ((pc.pageErrorCount || 0) > 0 || (pc.consoleErrorCount || 0) > 0) return false;
  const diag = rep.diagnostics && typeof rep.diagnostics === 'object' ? rep.diagnostics : {};
  if ((diag.errorCount || 0) > 0) return false;
  if (rep.sampleError) return false;
  if (rep.timedOut === true) return true;
  const fc = Array.isArray(rep.failedChecks) ? rep.failedChecks : [];
  if (fc.some((f) => ['timeout', 'steps-timeout', 'screenshot', 'screenshot-errors', 'screenshot-settle', 'checkpoint-metrics'].includes(f))) return true;
  const steps = rep.steps && Array.isArray(rep.steps.list) ? rep.steps.list : [];
  if (steps.some((s) => /timed out|CDP Runtime|CDP Page|websocket|socket hang|ECONN/i.test(`${s.error || ''} ${s.detail || ''}`))) return true;
  const text = JSON.stringify({ fc, reasons: rep.reasons || [], err: result.error || null });
  if (/timed out|timeout|CDP Runtime|CDP Page|runner exception|websocket|socket hang|ECONN/i.test(text)) return true;
  return false;
}

function buildAttemptRecord(attempt, startedAt, wallMs, result, extra) {
  const partial = result && result.__partial ? result.__partial : (extra && extra.partial ? extra.partial : null);
  return {
    attempt,
    startedAt,
    wallMs,
    ok: result.ok === true,
    exitCode: result.exitCode ?? null,
    error: result.error || null,
    watchdog: Boolean(extra && extra.watchdog),
    reportPath: result.reportPath || null,
    screenshotPath: result.screenshotPath || null,
    screenshotBytes: result.screenshotBytes ? result.screenshotBytes.byteLength : null,
    stderrTail: extra && extra.stderrTail ? extra.stderrTail : (partial && partial.stderrTail ? partial.stderrTail : null),
    partial: partial || null,
    recovery: extra && extra.recovery ? extra.recovery : null,
    reportSummary: extractReportSummary(result.report),
  };
}

function activeSlotFiles() {
  const dir = path.join(TEAM_DIR, 'slots');
  try {
    return fs.readdirSync(dir).filter((f) => f !== 'README.md' && !f.startsWith('released-'));
  } catch {
    return [];
  }
}

async function waitSlotsClear(maxMs) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const active = activeSlotFiles();
    if (active.length === 0) return { ok: true, active };
    if (Date.now() >= deadline) return { ok: false, active };
    await sleep(500);
  }
}

async function runOneEntry(item, log) {
  const { entry, meta } = item;
  const safeId = safeIdFor(entry);
  const rawDir = rawDirFor(entry);
  fs.mkdirSync(rawDir, { recursive: true });
  const attempts = [];
  let finalResult = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let preZero = await waitChromeZero(10000);
    let preRecovery = null;
    if (!preZero.ok) {
      preRecovery = await recoverChromeAndSlots();
      preZero = { ok: preRecovery.chromeZero, count: preRecovery.chromeCount };
      log(`[${safeId}] pre-attempt ${attempt} chrome nonzero -> recovery=${JSON.stringify(preRecovery)}`);
    }
    if (!preZero.ok) {
      throw new Error(`chrome count ${preZero.count} !== 0 before ${safeId} attempt ${attempt} after orphan cleanup; refusing to launch`);
    }
    const preSlots = await waitSlotsClear(10000);
    if (!preSlots.ok) {
      throw new Error(`active slot lock(s) ${preSlots.active.join(',')} before ${safeId} attempt ${attempt}; refusing to launch`);
    }
    for (const f of ['report.json', 'air.png']) {
      try { fs.rmSync(path.join(rawDir, f), { force: true }); } catch { /* ignore */ }
    }
    try { fs.rmSync(path.join(rawDir, 'checkpoints'), { recursive: true, force: true }); } catch { /* ignore */ }
    const options = buildEntryOptions(entry, meta, rawDir);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const runSampleFn = buildRunSampleFn(options);
    let watchdogFired = false;
    let timer = null;
    const runPromise = captureAirSampleScreenshot(options, { runSampleFn });
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __watchdog: true }), attemptHardCapMs);
    });
    let outcome;
    try {
      outcome = await Promise.race([runPromise, guard]);
      if (outcome && outcome.__watchdog) watchdogFired = true;
    } catch (err) {
      outcome = {
        ok: false,
        exitCode: 1,
        screenshotBytes: null,
        screenshotPath: null,
        reportPath: null,
        report: null,
        error: `driver caught: ${err && err.message ? err.message : String(err)}`,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
    runPromise.catch(() => {});
    const partialAtEnd = lastErrorPartial ? { ...lastErrorPartial } : null;
    let result;
    if (watchdogFired) {
      result = {
        ok: false,
        exitCode: 1,
        screenshotBytes: null,
        screenshotPath: null,
        reportPath: null,
        report: null,
        error: `driver watchdog: attempt exceeded ${attemptHardCapMs}ms hard cap (abandoned)`,
        __partial: partialAtEnd,
      };
    } else {
      result = outcome;
    }
    const wallMs = Date.now() - t0;
    let postZero = await waitChromeZero(watchdogFired ? 20000 : 10000);
    let recovery = null;
    if (!postZero.ok || watchdogFired) {
      recovery = await recoverChromeAndSlots();
      const slotClear = await waitSlotsClear(15000);
      recovery.slotClear = slotClear.ok;
      recovery.activeSlotsAfter = slotClear.active;
      await sleep(1000);
      recovery.slotsAfter = sweepDeadSlotLocks();
      const finalZero = await waitChromeZero(5000);
      postZero = { ok: finalZero.ok, count: finalZero.count };
    }
    const rec = buildAttemptRecord(attempt, startedAt, wallMs, result, {
      watchdog: watchdogFired,
      partial: partialAtEnd,
      recovery,
    });
    rec.chromeBefore = preZero.count;
    rec.chromeAfter = postZero.count;
    rec.preRecovery = preRecovery;
    attempts.push(rec);
    finalResult = result;
    log(`[${safeId}] attempt ${attempt}: ok=${rec.ok} exit=${rec.exitCode} wallMs=${wallMs} watchdog=${watchdogFired} chromeAfter=${postZero.count} err=${rec.error || '-'}`);
    if (rec.ok) break;
    const harness = isHarnessFailure(result);
    if (attempt === 1 && harness && postZero.ok) {
      log(`[${safeId}] harness/timeout failure detected -> single retry allowed`);
      await sleep(2000);
      continue;
    }
    if (!harness) log(`[${safeId}] product/deterministic failure (diagnostics/sampleError) -> no retry`);
    break;
  }
  fs.writeFileSync(path.join(rawDir, 'attempts.json'), `${JSON.stringify(attempts, null, 2)}\n`, 'utf8');
  return { attempts, finalResult };
}

function copyToEvidence(entry) {
  const safeId = safeIdFor(entry);
  const rawDir = rawDirFor(entry);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const airSrc = path.join(rawDir, 'air.png');
  const repSrc = path.join(rawDir, 'report.json');
  const copied = { airPng: null, reportJson: null };
  if (fs.existsSync(airSrc)) {
    const dst = path.join(EVIDENCE_DIR, `${safeId}.air.png`);
    fs.copyFileSync(airSrc, dst);
    copied.airPng = dst;
  }
  if (fs.existsSync(repSrc)) {
    const dst = path.join(EVIDENCE_DIR, `${safeId}.air-report.json`);
    fs.copyFileSync(repSrc, dst);
    copied.reportJson = dst;
  }
  return copied;
}

function summarizeEntry(item, analysisMap) {
  const { entry, meta, origPath, checks } = item;
  const safeId = safeIdFor(entry);
  const rawDir = rawDirFor(entry);
  const rawReportPath = path.join(rawDir, 'report.json');
  const rawAirPath = path.join(rawDir, 'air.png');
  const hasReport = fs.existsSync(rawReportPath);
  const hasAir = fs.existsSync(rawAirPath);
  let report = null;
  if (hasReport) {
    try { report = JSON.parse(fs.readFileSync(rawReportPath, 'utf8')); } catch { report = null; }
  }
  let attempts = null;
  const attemptsPath = path.join(rawDir, 'attempts.json');
  if (fs.existsSync(attemptsPath)) {
    try { attempts = JSON.parse(fs.readFileSync(attemptsPath, 'utf8')); } catch { attempts = null; }
  }
  const rep = extractReportSummary(report);
  let diff = null;
  if (hasAir) {
    try { diff = diffEntry(origPath, rawAirPath); } catch (err) { diff = { error: String(err && err.message ? err.message : err) }; }
  }
  const origFinalVirtualMs = typeof meta.origFinalVirtualMs === 'number' ? meta.origFinalVirtualMs : null;
  const tl = rep ? rep.frozenTimeline : null;
  let airFinalVirtualMs = null;
  let virtualSource = null;
  if (tl && typeof tl.finalVirtualMs === 'number') {
    airFinalVirtualMs = tl.finalVirtualMs;
    virtualSource = 'report.frozenTimeline.finalVirtualMs';
  } else if (rep && typeof rep.gameAgeMs === 'number') {
    airFinalVirtualMs = (rep.frozenClockMs ?? VIRTUAL_SEED) + rep.gameAgeMs;
    virtualSource = 'seed+report.gameAgeMs';
  }
  const deltaMs = airFinalVirtualMs !== null && origFinalVirtualMs !== null ? airFinalVirtualMs - origFinalVirtualMs : null;
  const phaseSkewSuspect = deltaMs !== null ? Math.abs(deltaMs) > 24 : null;
  const seedPlusAge = rep && typeof rep.gameAgeMs === 'number' ? (rep.frozenClockMs ?? VIRTUAL_SEED) + rep.gameAgeMs : null;
  const observedMode = rep && rep.diagnostics ? rep.diagnostics.mode : null;
  const modeExpect = entry.modeExpect;
  const modeOk = observedMode !== null && observedMode === modeExpect;
  const gl = rep && rep.diagnostics ? {
    sharedGlFrames: rep.diagnostics.sharedGlFrames,
    sharedGlPresentedFrames: rep.diagnostics.sharedGlPresentedFrames,
    presentedFrames: rep.diagnostics.presentedFrames,
    presentSkipped: rep.diagnostics.presentSkipped,
    presentErrors: rep.diagnostics.presentErrors,
    renderCalls: rep.diagnostics.renderCalls,
    frameCount: rep.diagnostics.frameCount,
  } : null;
  const zeroPresentSuspect = modeExpect === 'webgl2-3d' && gl
    ? ((typeof gl.sharedGlPresentedFrames === 'number' && gl.sharedGlPresentedFrames === 0)
      && (typeof gl.presentedFrames === 'number' && gl.presentedFrames === 0))
    : false;
  const analysis = analysisMap && analysisMap[entry.id] ? analysisMap[entry.id] : null;
  return {
    id: entry.id,
    safeId,
    gameId: entry.gameId,
    screenKey: entry.screenKey,
    viewportKey: entry.viewportKey,
    viewport: entry.viewport,
    modeExpect,
    hoverVariant: entry.hoverVariant || null,
    labels: LABELS,
    origPngPath: origPath,
    origSha256: checks.origSha256,
    origShaMatch: checks.origShaMatch,
    origDims: checks.dims,
    origDimsMatch: checks.dimsMatch,
    stepsEqualMeta: checks.stepsEqualMeta,
    airPngPath: hasAir ? path.join(EVIDENCE_DIR, `${safeId}.air.png`) : null,
    airReportPath: hasReport ? path.join(EVIDENCE_DIR, `${safeId}.air-report.json`) : null,
    rawAirPngPath: hasAir ? rawAirPath : null,
    rawReportPath: hasReport ? rawReportPath : null,
    attemptCount: attempts ? attempts.length : (hasReport ? 1 : 0),
    attempts: attempts
      ? attempts.map((a) => ({
        attempt: a.attempt,
        startedAt: a.startedAt,
        wallMs: a.wallMs,
        ok: a.ok,
        exitCode: a.exitCode,
        error: a.error,
        chromeBefore: a.chromeBefore,
        chromeAfter: a.chromeAfter,
        reportPass: a.reportSummary ? a.reportSummary.pass : null,
        stepsPass: a.reportSummary ? a.reportSummary.stepsPass : null,
      }))
      : null,
    gates: {
      stepsPass: rep ? rep.stepsPass : null,
      reportPass: rep ? rep.pass : false,
      screenshotPresent: rep && rep.screenshot ? rep.screenshot.present : false,
      settleStable: rep && rep.screenshot ? rep.screenshot.settleStable : null,
      screenshotErrors: rep && rep.screenshot ? rep.screenshot.errors : null,
      runtimeErrorCount: rep ? rep.runtimeErrors.count : null,
      webhostErrorCount: rep ? rep.runtimeErrors.webhostErrorCount : null,
      diagErrorCount: rep ? rep.diagnostics.errorCount : null,
      diagErrors: rep ? rep.diagnostics.errors : null,
      consoleErrorCount: rep && rep.console ? rep.console.consoleErrorCount : null,
      pageErrorCount: rep && rep.console ? rep.console.pageErrorCount : null,
      consoleErrors: rep && rep.console ? rep.console.consoleErrors : null,
      pageErrors: rep && rep.console ? rep.console.pageErrors : null,
      zeroDomPass: rep && rep.zeroDom ? rep.zeroDom.pass : null,
      failedChecks: rep ? rep.failedChecks : null,
      reasons: rep ? rep.reasons : null,
      timedOut: rep ? rep.timedOut : null,
      sampleError: rep ? rep.sampleError : null,
    },
    mode: observedMode,
    modeOk,
    glCounters: gl,
    zeroPresentSuspect,
    glError: null,
    frozenTimeline: tl,
    virtual: {
      seedMs: rep ? rep.frozenClockMs : VIRTUAL_SEED,
      origFinalVirtualMs,
      airFinalVirtualMs,
      virtualSource,
      seedPlusGameAgeMs: seedPlusAge,
      deltaMs,
      phaseSkewSuspect,
      frozenClockMs: rep ? rep.frozenClockMs : null,
      minGameAgeMs: rep ? rep.minGameAgeMs : null,
      gameAgeMs: rep ? rep.gameAgeMs : null,
      embedded: rep ? rep.embedded : null,
    },
    diff,
    steps: rep ? rep.steps : null,
    realFailure: analysis ? analysis.realFailure === true : null,
    buckets: analysis && Array.isArray(analysis.buckets) ? analysis.buckets : [],
    visualNotes: analysis && typeof analysis.visualNotes === 'string' ? analysis.visualNotes : '',
    verdict: analysis && typeof analysis.verdict === 'string' ? analysis.verdict : '',
    severity: analysis && typeof analysis.severity === 'string' ? analysis.severity : null,
    analysisMissing: analysis === null,
  };
}

function cmdPlan() {
  const { entries } = loadManifest();
  let bad = 0;
  console.log('entries=' + entries.length + ' buildAirArmOptions=' + (buildAirArmOptions ? 'present' : 'MISSING'));
  for (const item of entries) {
    const { entry, meta, checks } = item;
    const rawDir = rawDirFor(entry);
    const plan = planEntryOptions(entry, meta, rawDir);
    const arm = plan.arm;
    const targetOk = arm ? arm.postStepsVirtualTarget === meta.origFinalVirtualMs : null;
    const preOk = arm ? arm.minGameAgeMs === 0 : null;
    if (!checks.origShaMatch || !checks.dimsMatch || !checks.stepsEqualMeta || !checks.siteNonEmpty || arm === null || !targetOk || !preOk) bad += 1;
    console.log(JSON.stringify({
      id: entry.id,
      origShaMatch: checks.origShaMatch,
      dimsMatch: checks.dimsMatch,
      stepsEqualMeta: checks.stepsEqualMeta,
      siteNonEmpty: checks.siteNonEmpty,
      steps: meta.steps.length,
      advanceMs: meta.advanceMs,
      metaOrigFinalVirtualMs: meta.origFinalVirtualMs,
      armError: plan.armError,
      minGameAgeMs: arm ? arm.minGameAgeMs : null,
      preStepsMinGameAgeMs: arm ? arm.preStepsMinGameAgeMs : null,
      postStepsVirtualTarget: arm ? arm.postStepsVirtualTarget : null,
      targetOk,
      perStepPumpsMs: arm && arm.virtualTimeline ? arm.virtualTimeline.perStepPumpsMs : null,
    }));
  }
  console.log('plan_bad=' + bad);
  return bad === 0 ? 0 : 1;
}

function cmdPrecheck() {
  const gate = m1485Gate();
  const c = chromeCount();
  const team = scanTeamState();
  let manifestInfo = null;
  try {
    const { entries } = loadManifest();
    manifestInfo = {
      entries: entries.length,
      allShaMatch: entries.every((x) => x.checks.origShaMatch),
      allDimsMatch: entries.every((x) => x.checks.dimsMatch),
      allStepsEqual: entries.every((x) => x.checks.stepsEqualMeta),
      allSitesNonEmpty: entries.every((x) => x.checks.siteNonEmpty),
      shaMismatches: entries.filter((x) => !x.checks.origShaMatch).map((x) => x.entry.id),
      dimMismatches: entries.filter((x) => !x.checks.dimsMatch).map((x) => x.entry.id),
    };
  } catch (err) {
    manifestInfo = { error: String(err && err.message ? err.message : err) };
  }
  console.log(JSON.stringify({
    worktree: WORKTREE,
    chrome: CHROME,
    chromeExists: fs.existsSync(CHROME),
    chromeCount: c,
    m1485Gate: gate,
    teamState: team,
    manifest: manifestInfo,
  }, null, 2));
  return 0;
}

function prelaunchGate() {
  const gate = m1485Gate();
  const reasons = [];
  if (!gate.ok) reasons.push('M1485 gate not satisfied: ' + gate.reasons.join('; '));
  const c = chromeCount();
  if (c !== 0) reasons.push('chrome process count is ' + c + ' (must be 0)');
  const team = scanTeamState();
  if (team.chromeLock) reasons.push('.team/chrome.lock exists');
  if (team.perfActive) reasons.push('.team/air-perf-active exists');
  if (team.activeSlots.length >= 2) reasons.push('.team/slots has ' + team.activeSlots.length + ' active slots (max 2)');
  if (!fs.existsSync(CHROME)) reasons.push('chrome binary missing at ' + CHROME);
  return { ok: reasons.length === 0, reasons, gate, chromeCount: c, teamState: team };
}

function selectEntries(entries, filters) {
  let out = entries;
  if (filters.only) {
    const wanted = String(filters.only).split(',').map((s) => s.trim()).filter(Boolean);
    out = out.filter((x) => wanted.some((w) => x.entry.id.includes(w) || safeIdFor(x.entry).includes(w)));
  }
  if (filters.game) out = out.filter((x) => x.entry.gameId === filters.game);
  if (filters.screen) out = out.filter((x) => x.entry.screenKey === filters.screen);
  if (filters.viewport) out = out.filter((x) => x.entry.viewportKey === filters.viewport);
  return out;
}

async function cmdRun(filters) {
  const pre = prelaunchGate();
  if (!pre.ok) {
    console.error('PRELAUNCH_GATE_REFUSED: ' + pre.reasons.join(' | '));
    console.error(JSON.stringify(pre));
    return 2;
  }
  const { entries } = loadManifest();
  const selected = selectEntries(entries, filters);
  console.log('PRELAUNCH_OK entries=' + selected.length + ' activeSlots=' + pre.teamState.activeSlots.length + ' hardCapMs=' + attemptHardCapMs);
  console.log('SELECTED=' + selected.map((x) => safeIdFor(x.entry)).join(','));
  for (const item of selected) {
    const safeId = safeIdFor(item.entry);
    console.log('=== ENTRY ' + safeId + ' === ' + new Date().toISOString());
    const { attempts, finalResult } = await runOneEntry(item, (m) => console.log(m));
    copyToEvidence(item.entry);
    const last = attempts[attempts.length - 1];
    console.log('=== DONE ' + safeId + ' attempts=' + attempts.length + ' ok=' + (last && last.ok) + ' reportPass=' + (last && last.reportSummary ? last.reportSummary.pass : false) + ' chromeAfter=' + (last ? last.chromeAfter : 'n/a') + ' === ' + new Date().toISOString());
  }
  const finalChrome = await waitChromeZero(10000);
  console.log('FINAL chromeCount=' + finalChrome.count);
  return finalChrome.ok ? 0 : 1;
}

function escapeCell(s) {
  return String(s === null || s === undefined ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function fmtNum(n, digits) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 'n/a';
  return digits === undefined ? String(n) : n.toFixed(digits);
}

function buildSummaryMarkdown(results) {
  const lines = [];
  lines.push('# M1496 AIR-only 18-cell gameplay comparison vs frozen original goldens');
  lines.push('');
  lines.push('- Generated: ' + results.meta.generatedAt);
  lines.push('- Worktree: `' + results.meta.worktree + '`');
  lines.push('- HEAD: `' + results.meta.worktreeHead + '` (branch `' + results.meta.worktreeBranch + '`)');
  lines.push('- M1485 carrier: branch tip `' + results.meta.m1485.m1485Tip + '`, ancestor of HEAD: ' + results.meta.m1485.headHasM1485 + ', ancestor of ' + BASE_REF + ': ' + results.meta.m1485.baseHasM1485);
  lines.push('- Labels: **windowValid=false, perfClaim=false**');
  lines.push('- Chrome discipline: one Chrome at a time via captureAirSampleScreenshot; pre/post Get-Process chrome counts in per-entry attempts.');
  lines.push('');
  lines.push('## All entries (all 18)');
  lines.push('');
  lines.push('| # | Entry | Viewport | stepsPass | reportPass | runtimeErrs | mode (obs/exp) | virtualDeltaMs | tol24% | meanAbs | buckets | short verdict |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  results.entries.forEach((e, i) => {
    const g = e.gates || {};
    const rt = (g.runtimeErrorCount === null || g.runtimeErrorCount === undefined ? 'n/a' : g.runtimeErrorCount)
      + '/' + (g.webhostErrorCount === null || g.webhostErrorCount === undefined ? 'n/a' : g.webhostErrorCount);
    const mode = (e.mode || 'n/a') + '/' + (e.modeExpect || 'n/a');
    const d = e.diff && typeof e.diff.tol24Pct === 'number' ? e.diff : null;
    lines.push('| ' + (i + 1) + ' | ' + escapeCell(e.id) + ' | ' + escapeCell(e.viewportKey) + ' | ' + String(g.stepsPass) + ' | ' + String(g.reportPass) + ' | ' + rt + ' | ' + escapeCell(mode) + ' | ' + fmtNum(e.virtual ? e.virtual.deltaMs : null) + ' | ' + (d ? fmtNum(d.tol24Pct, 4) : 'n/a') + ' | ' + (d ? fmtNum(d.meanAbs, 4) : 'n/a') + ' | ' + escapeCell((e.buckets || []).join(', ')) + ' | ' + escapeCell(e.verdict || '') + ' |');
  });
  lines.push('');
  lines.push('## Ranked render differences (tol24% descending, entries with a captured air.png)');
  lines.push('');
  lines.push('| Rank | Entry | tol24% | meanAbs | inkMass | maxChannelDiff | deltaMs | phaseSkewSuspect | realFailure | Buckets |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  const ranked = results.entries
    .filter((e) => e.diff && typeof e.diff.tol24Pct === 'number')
    .slice()
    .sort((a, b) => b.diff.tol24Pct - a.diff.tol24Pct);
  ranked.forEach((e, i) => {
    lines.push('| ' + (i + 1) + ' | ' + escapeCell(e.id) + ' | ' + fmtNum(e.diff.tol24Pct, 4) + ' | ' + fmtNum(e.diff.meanAbs, 4) + ' | ' + fmtNum(e.diff.inkMass, 6) + ' | ' + String(e.diff.maxChannelDiff) + ' | ' + fmtNum(e.virtual ? e.virtual.deltaMs : null) + ' | ' + String(e.virtual ? e.virtual.phaseSkewSuspect : null) + ' | ' + String(e.realFailure) + ' | ' + escapeCell((e.buckets || []).join(', ')) + ' |');
  });
  lines.push('');
  lines.push('## Hard-gate detail per entry');
  lines.push('');
  lines.push('| Entry | attempts | screenshot.present | settleStable | zeroDom | consoleErr/pageErr | diagErr | gl(sharedGlFrames/sharedGlPresented/presented/skipped/errors) | origFinalVirtualMs | airFinalVirtualMs | virtualSource |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const e of results.entries) {
    const g = e.gates || {};
    const gl = e.glCounters;
    const glText = gl
      ? [gl.sharedGlFrames, gl.sharedGlPresentedFrames, gl.presentedFrames, gl.presentSkipped, gl.presentErrors].map((v) => (v === null || v === undefined ? 'n/a' : v)).join('/')
      : 'n/a';
    lines.push('| ' + escapeCell(e.id) + ' | ' + e.attemptCount + ' | ' + String(g.screenshotPresent) + ' | ' + String(g.settleStable) + ' | ' + String(g.zeroDomPass) + ' | ' + String(g.consoleErrorCount) + '/' + String(g.pageErrorCount) + ' | ' + String(g.diagErrorCount) + ' | ' + escapeCell(glText) + ' | ' + fmtNum(e.virtual ? e.virtual.origFinalVirtualMs : null) + ' | ' + fmtNum(e.virtual ? e.virtual.airFinalVirtualMs : null) + ' | ' + escapeCell(e.virtual ? e.virtual.virtualSource : '') + ' |');
  }
  lines.push('');
  lines.push('## Visual notes');
  for (const e of results.entries) {
    if (!e.visualNotes) continue;
    lines.push('');
    lines.push('### ' + e.id);
    lines.push('');
    lines.push(e.visualNotes);
  }
  lines.push('');
  return lines.join('\n') + '\n';
}

function cmdSummarize() {
  const { entries } = loadManifest();
  let analysisMap = {};
  if (fs.existsSync(ANALYSIS_PATH)) {
    try { analysisMap = JSON.parse(fs.readFileSync(ANALYSIS_PATH, 'utf8')); } catch { analysisMap = {}; }
  }
  const resultsEntries = [];
  for (const item of entries) {
    copyToEvidence(item.entry);
    resultsEntries.push(summarizeEntry(item, analysisMap));
  }
  const gate = m1485Gate();
  const results = {
    schema: 'm1496-air-game-compare-results/1',
    missionId: 'M1496',
    meta: {
      generatedAt: new Date().toISOString(),
      worktree: WORKTREE,
      worktreeHead: gate.git.head || null,
      worktreeBranch: (() => { try { return git(['branch', '--show-current']); } catch { return null; } })(),
      m1485: gate.git,
      m1485DiskMarkers: gate.diskMarkers,
      labels: LABELS,
      goldenManifest: GOLDEN_MANIFEST,
      goldenManifestMission: 'M1488',
      frozenClockMs: VIRTUAL_SEED,
      virtualStepMs: VIRTUAL_STEP_MS,
      evidenceDir: EVIDENCE_DIR,
    },
    entries: resultsEntries,
  };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const resultsPath = path.join(EVIDENCE_DIR, 'air-game-compare-results.json');
  const summaryPath = path.join(EVIDENCE_DIR, 'summary.md');
  const jsonText = JSON.stringify(results, null, 2) + '\n';
  fs.writeFileSync(resultsPath, jsonText, 'utf8');
  fs.writeFileSync(path.join(HERE, 'air-game-compare-results.local.json'), jsonText, 'utf8');
  const md = buildSummaryMarkdown(results);
  fs.writeFileSync(summaryPath, md, 'utf8');
  fs.writeFileSync(path.join(HERE, 'summary.local.md'), md, 'utf8');
  const withDiff = resultsEntries.filter((e) => e.diff && typeof e.diff.tol24Pct === 'number').length;
  console.log('summarize entries=' + resultsEntries.length + ' withDiff=' + withDiff + ' analysisMissing=' + resultsEntries.filter((e) => e.analysisMissing).length);
  console.log('resultsPath=' + resultsPath);
  console.log('summaryPath=' + summaryPath);
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0] || '--precheck';
  const flag = (name) => {
    const idx = argv.indexOf(name);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const filters = {
    only: flag('--only'),
    game: flag('--game'),
    screen: flag('--screen'),
    viewport: flag('--viewport'),
  };
  const capRaw = flag('--hard-cap-ms');
  if (capRaw && Number.isFinite(Number(capRaw)) && Number(capRaw) > 0) attemptHardCapMs = Number(capRaw);
  if (mode === '--plan') return cmdPlan();
  if (mode === '--precheck') return cmdPrecheck();
  if (mode === '--summarize') return cmdSummarize();
  if (mode === '--run') return cmdRun(filters);
  console.error('usage: driver.mjs --precheck | --plan | --run [--only a,b] [--game id] [--screen key] [--viewport WxH@dpr] [--hard-cap-ms N] | --summarize');
  return 2;
}

main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  console.error('DRIVER_ERROR: ' + (err && err.stack ? err.stack : String(err)));
  process.exitCode = 1;
});
