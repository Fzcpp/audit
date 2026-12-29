/**
 * High-level local hardware-GPU exclusive performance window harness.
 *
 * Flow:
 *   static server (optional, when serveDir given; always closed in finally)
 *   -> acquirePerfWindow (atomic chrome.lock + .team/air-perf-active in MAIN checkout .team)
 *   -> launch Chrome (never passes --disable-gpu; headless first, automatic fallback to
 *      headless:false at off-screen --window-position=-32000,-32000 when UNMASKED_RENDERER
 *      reports SwiftShader/software)
 *   -> window-level pre CPU calibration (Node + page) & competing-slot snapshot
 *   -> N rounds of measureScenario (fresh context, deviceScaleFactor 1) with per-round CPU calib
 *   -> window-level post CPU calibration (Node + page)
 *   -> close browser, wait for own Chrome tree exit (and chrome procs zero when 0 before lock)
 *   -> competing-slot snapshot after, releasePerfWindow (ownership-checked rename)
 *   -> computeWindowSummary + evaluateWindowValidity
 */

import fs from 'node:fs';
import {
  acquirePerfWindow,
  releasePerfWindow,
  isPerfWindowLockHeld,
  resolvePerfWindowPaths,
} from './window-lock.mjs';
import {
  evaluateWindowValidity,
  summarizeSamples,
  computeCpuDrift,
  PHASE_TIMING_FIELDS,
  summarizeAbbaComparison,
} from './pure-stats.mjs';
import { isHardwareGpuRenderer } from './gpu-check.mjs';
import { measureScenario, readWebglRenderer } from './measure.mjs';
import { measureNodeCpuMs } from './cpu-calib.mjs';
import { loadPlaywright, resolveChromeExecutable } from './playwright-loader.mjs';
import { startStaticServer } from './static-server.mjs';
import {
  countActiveSlots,
  listSystemProcessesDefault,
  countChromeProcesses,
  computeOwnChromeProcessClosure,
  computeForeignChromeCount,
} from '../harness/clean-window.mjs';

export const AIR_PERF_REPORT_SCHEMA = 'air-perf-window/1';
export const DEFAULT_CALIBRATION_ITERATIONS = 200000;

function defaultNow() {
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeChromeProcesses() {
  try {
    return listSystemProcessesDefault().filter((p) => /chrome|chromium/i.test(String(p.name || '')));
  } catch {
    return [];
  }
}

export async function drainBeforePerfWindow(options = {}) {
  const nowFn = options.now || defaultNow;
  const sleepFn = options.sleep || sleep;
  const timeoutMs = options.timeoutMs === undefined ? 120000 : options.timeoutMs;
  const pollMs = options.pollMs === undefined ? 500 : options.pollMs;
  const requiredClean = options.requiredClean === undefined ? 2 : options.requiredClean;
  const minCleanIntervalMs = options.minCleanIntervalMs === undefined ? 500 : options.minCleanIntervalMs;
  const lockPath = options.lockPath;
  const slotsDir = options.slotsDir;
  const requireZeroChrome = options.requireZeroChrome !== false;
  const probeProcesses = typeof options.probeProcesses === 'function' ? options.probeProcesses : safeChromeProcesses;

  const started = nowFn();
  let streak = 0;
  let firstCleanAt = null;
  let last = null;

  for (;;) {
    const t = nowFn();
    let chromeCount = null;
    try {
      const procs = probeProcesses();
      chromeCount = Array.isArray(procs) ? (procs.every((p) => typeof p === 'object') ? countChromeProcesses(procs) : procs.length) : null;
    } catch {
      chromeCount = null;
    }
    let activeSlots = null;
    try { activeSlots = countActiveSlots(slotsDir); } catch { activeSlots = null; }
    const lockExistsResolved = typeof options.existsSync === 'function'
      ? Boolean(options.existsSync(lockPath))
      : (typeof lockPath === 'string' ? fs.existsSync(lockPath) : false);
    const clean = !lockExistsResolved
      && activeSlots === 0
      && (!requireZeroChrome || chromeCount === 0);
    last = { lockExists: lockExistsResolved, activeSlots, chromeCount };

    if (clean) {
      if (streak === 0) firstCleanAt = t;
      streak += 1;
      if (streak >= requiredClean && (requiredClean <= 1 || t - firstCleanAt >= minCleanIntervalMs)) {
        return { ok: true, waitedMs: t - started, lastSample: last };
      }
    } else {
      streak = 0;
      firstCleanAt = null;
    }

    if (t - started >= timeoutMs) {
      return { ok: false, timedOut: true, waitedMs: t - started, lastSample: last };
    }
    const remaining = timeoutMs - (nowFn() - started);
    await sleepFn(Math.max(0, Math.min(pollMs, remaining > 0 ? remaining : 0)));
  }
}

export function summarizeCrossRoundTiming(rounds) {
  const fields = ['bootPrewarmMs', 'mountMs', 'firstFrameMs', 'mountWallMs', ...PHASE_TIMING_FIELDS];
  const phaseFields = new Set(PHASE_TIMING_FIELDS);
  const out = {};
  const notes = [];
  for (const key of fields) {
    // Phase fields keep measured 0 (idle frame: layoutMs=0 with
    // layoutRan=false is a real measurement, shapePhaseTimings keeps it);
    // boot/mount fields keep the pre-existing >0 filter (they are elapsed
    // spans whose 0 is the unmeasured sentinel, not an idle phase).
    const keep = phaseFields.has(key)
      ? (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
      : (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
    const values = rounds
      .map((r) => r && r.timing ? r.timing[key] : null)
      .filter(keep);
    const summary = summarizeSamples(values);
    const p95 = values.length >= 5 ? summary.p95 : null;
    if (values.length < 5 && values.length > 0) {
      notes.push(`${key}: p95=null because round count with values (${values.length}) < 5`);
    }
    out[key] = {
      p50: summary.p50,
      median: summary.p50,
      mean: summary.mean,
      min: summary.min,
      max: summary.max,
      p95,
      n: values.length,
    };
  }
  return { timing: out, notes };
}

export function computeWindowSummary(roundResults, extra = {}) {
  const rounds = Array.isArray(roundResults) ? roundResults : [];
  const { timing, notes } = summarizeCrossRoundTiming(rounds);

  const allFrames = [];
  const allClickSamples = [];
  for (const r of rounds) {
    if (!r) continue;
    if (r.samples && Array.isArray(r.samples.framesMs)) {
      allFrames.push(...r.samples.framesMs.filter((v) => typeof v === 'number' && Number.isFinite(v)));
    }
    if (r.samples && Array.isArray(r.samples.clickToNextPaintMs)) {
      allClickSamples.push(...r.samples.clickToNextPaintMs.filter((v) => typeof v === 'number' && Number.isFinite(v)));
    }
  }

  const frameSummary = summarizeSamples(allFrames);
  const framePerRoundMedian = summarizeSamples(rounds.map((r) => r && r.frameStats ? r.frameStats.p50 : null).filter((v) => typeof v === 'number'));

  return {
    timing,
    timingNotes: notes,
    aggregation: 'timing: cross-round median(p50)/p95 (p95 only when >=5 rounds); frameStats/interaction: pooled samples across rounds (plus cross-round median of round p50 for frames)',
    frameStats: frameSummary,
    frameP50AcrossRounds: framePerRoundMedian.p50,
    interaction: {
      clickToNextPaintMs: summarizeSamples(allClickSamples),
      eventCountTotal: rounds.reduce((acc, r) => acc + (r && r.interaction && typeof r.interaction.eventCount === 'number' ? r.interaction.eventCount : 0), 0),
    },
    idle: {
      rafCallbacksIn1sValues: rounds.map((r) => r && r.idle ? r.idle.rafCallbacksIn1s : null).filter((v) => typeof v === 'number'),
      rafCallbacksIn1sSummary: summarizeSamples(rounds.map((r) => r && r.idle ? r.idle.rafCallbacksIn1s : null).filter((v) => typeof v === 'number')),
      perRound: rounds.map((r) => r ? r.idle : null),
    },
    memory: {
      perRound: rounds.map((r) => r ? r.memory : null),
      medianRetainedSlopeBytesPerCycle: summarizeSamples(
        rounds.map((r) => (r && r.memory ? r.memory.retainedSlopeBytesPerCycle : null)).filter((v) => typeof v === 'number'),
      ).p50,
    },
    cpuCalibration: extra.cpuCalibration || null,
    windowCpuMs: extra.windowCpuMs || null,
    perRoundCpuPageMs: rounds.map((r) => (r && r.cpu ? [r.cpu.prePageCpuMs, r.cpu.postPageCpuMs] : [null, null])),
  };
}

function countForeignChromeSafe(ownRootPid) {
  try {
    const rows = listSystemProcessesDefault().filter((p) => /chrome/i.test(String(p.name || '')));
    const total = countChromeProcesses(rows);
    if (total === 0) return 0;
    if (!ownRootPid) return null;
    const closure = computeOwnChromeProcessClosure(rows, ownRootPid);
    const own = closure.count;
    const foreign = computeForeignChromeCount({ totalChrome: total, ownChrome: Math.min(own, total) });
    return foreign === null ? null : foreign;
  } catch {
    return null;
  }
}

async function probeForeignChromeForBrowser(browser, context) {
  if (!browser) return null;
  let session = null;
  let ownSession = false;
  let ownContext = false;
  let page = null;
  let ctx = context || null;
  try {
    if (typeof browser.newBrowserCDPSession === 'function') {
      session = await browser.newBrowserCDPSession();
      ownSession = true;
    } else {
      if (!ctx) {
        ctx = await browser.newContext({ viewport: { width: 200, height: 200 } });
        ownContext = true;
      }
      page = await ctx.newPage();
      session = await ctx.newCDPSession(page);
      ownSession = true;
    }
    const info = await session.send('SystemInfo.getProcessInfo');
    const procs = info && Array.isArray(info.processInfo) ? info.processInfo : [];
    const browserProc = procs.find((p) => p && p.type === 'browser' && typeof p.id === 'number');
    if (browserProc) return countForeignChromeSafe(browserProc.id);
    return null;
  } catch {
    return null;
  } finally {
    if (ownSession && session) {
      try { await session.detach(); } catch { /* ignore */ }
    }
    if (page && ownSession && ownContext) await page.close().catch(() => {});
    if (ownContext && ctx) await ctx.close().catch(() => {});
  }
}

function chromeArgs(extraArgs = [], extraWindowPosition = false) {
  const args = [
    '--no-sandbox',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
  ];
  if (extraWindowPosition) {
    args.push('--window-position=-32000,-32000', '--window-size=1280,900');
  }
  for (const a of extraArgs) {
    if (a === '--disable-gpu' || a.startsWith('--disable-gpu=')) continue;
    args.push(a);
  }
  return args;
}

export async function launchChromeWithHardwareGpu(options = {}) {
  const playwright = options.playwright || loadPlaywright({ playwrightFrom: options.playwrightFrom });
  const executablePath = resolveChromeExecutable({ chromePath: options.chromePath });
  const headlessFirst = options.headless === undefined ? true : Boolean(options.headless);
  const extraArgs = Array.isArray(options.chromeArgs) ? options.chromeArgs : [];
  const probeViewport = { width: 640, height: 480 };

  async function tryLaunch(headlessFlag, offscreenPosition) {
    let browser = null;
    try {
      browser = await playwright.chromium.launch({
        executablePath,
        headless: headlessFlag,
        args: chromeArgs(extraArgs, offscreenPosition),
        timeout: options.launchTimeoutMs || 60000,
      });
      const ctx = await browser.newContext({ viewport: probeViewport, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      await page.goto('about:blank');
      const gpu = await readWebglRenderer(page);
      let chromeVersion = null;
      try { chromeVersion = browser.version(); } catch { /* ignore */ }
      await ctx.close().catch(() => {});
      return { ok: true, browser, gpu, chromeVersion, usedHeadless: headlessFlag, executablePath };
    } catch (err) {
      if (browser) await browser.close().catch(() => {});
      return { ok: false, error: err && err.message ? err.message : String(err), usedHeadless: headlessFlag, executablePath };
    }
  }

  const first = await tryLaunch(headlessFirst, false);
  const firstHw = first.ok && first.gpu && isHardwareGpuRenderer(first.gpu.renderer);
  if (firstHw || options.allowHeadedFallback === false) {
    return {
      ...first,
      isHardwareGpu: firstHw,
      headlessFallbackUsed: false,
      headlessFallbackReason: first.ok ? null : `initial launch failed: ${first.error}`,
      attempts: [first.ok ? { usedHeadless: first.usedHeadless, renderer: first.gpu && first.gpu.renderer, isHardwareGpu: firstHw } : { usedHeadless: first.usedHeadless, error: first.error }],
    };
  }

  const firstInfo = first.ok
    ? { usedHeadless: first.usedHeadless, renderer: first.gpu && first.gpu.renderer, isHardwareGpu: firstHw }
    : { usedHeadless: first.usedHeadless, error: first.error };
  if (first.browser) await first.browser.close().catch(() => {});

  const second = await tryLaunch(false, true);
  const secondHw = second.ok && second.gpu && isHardwareGpuRenderer(second.gpu.renderer);
  const secondInfo = second.ok
    ? { usedHeadless: second.usedHeadless, renderer: second.gpu && second.gpu.renderer, isHardwareGpu: secondHw }
    : { usedHeadless: second.usedHeadless, error: second.error };

  if (secondHw || !first.ok) {
    return {
      ...second,
      isHardwareGpu: secondHw,
      headlessFallbackUsed: true,
      headlessFallbackReason: firstHw ? null : (first.ok
        ? `headless renderer was software ("${first.gpu && first.gpu.renderer}"); relaunched headless=false offscreen for hardware GPU`
        : `headless launch failed (${first.error}); relaunched headless=false offscreen`),
      attempts: [firstInfo, secondInfo],
    };
  }

  await second.browser.close().catch(() => {});
  const headlessAgain = await tryLaunch(true, false);
  return {
    ...headlessAgain,
    isHardwareGpu: headlessAgain.ok && headlessAgain.gpu ? isHardwareGpuRenderer(headlessAgain.gpu.renderer) : false,
    headlessFallbackUsed: false,
    headlessFallbackReason: 'headed fallback also reported software renderer; retained initial headless renderer info',
    attempts: [firstInfo, secondInfo],
  };
}

/**
 * Run a full exclusive performance window.
 */
export async function runPerfHarness(options = {}) {
  const nowFn = typeof options.nowImpl === 'function' ? options.nowImpl : defaultNow;
  const startedAtMs = nowFn();
  const rounds = typeof options.rounds === 'number' && Number.isFinite(options.rounds) && options.rounds >= 1
    ? Math.floor(options.rounds)
    : 5;
  const timeoutMs = options.timeoutMs === undefined ? 120000 : options.timeoutMs;
  const repoRoot = options.repoRoot || process.cwd();
  const paths = resolvePerfWindowPaths({ repoRoot, teamDir: options.teamDir });
  const requireHardwareGpu = options.requireHardwareGpu === undefined ? true : Boolean(options.requireHardwareGpu);
  const cpuDriftTolerance = options.cpuDriftTolerance === undefined ? 0.15 : options.cpuDriftTolerance;

  const scenario = options.scenario || {
    name: options.name || 'default-scenario',
    viewport: options.viewport || { width: 1280, height: 800 },
    interactions: options.selector ? [{ selector: options.selector, action: 'click' }] : [],
  };

  let server = null;
  let handle = null;
  let browserLaunch = null;
  let browser = null;
  let fatalError = null;
  let preCpuNodeMs = null;
  let postCpuNodeMs = null;
  let prePageCpuMs = null;
  let postPageCpuMs = null;
  let competingSlotsBefore = null;
  let competingSlotsAfter = null;
  let chromeBeforeLock = null;
  let chromeAfterClose = null;
  let foreignChromeMax = null;
  let foreignChromeObservedCount = 0;
  let lockHeldThroughout = false;
  let lockMissingDuringRunCount = 0;
  let lockRel = null;
  let drainResult = null;
  let pageErrors = [];
  let bootErrors = [];
  const consoleErrors = [];
  const roundResults = [];
  let url = options.url || null;
  let gpuInfo = null;
  let chromeVersion = null;
  let releaseChecked = false;
  let finishedAtMs = null;

  const checkLockHealth = () => {
    if (!handle) return;
    const ok = isPerfWindowLockHeld(handle);
    if (!ok) {
      lockHeldThroughout = false;
      lockMissingDuringRunCount += 1;
    } else {
      lockHeldThroughout = true;
    }
  };

  try {
    if (options.serveDir) {
      server = await startStaticServer(options.serveDir);
      url = server.urlFor(options.urlPath || options.path || '/index.html');
    }
    if (!url || typeof url !== 'string') {
      throw new Error('runPerfHarness requires url or serveDir');
    }

    try { competingSlotsBefore = countActiveSlots(paths.slotsDir); } catch { competingSlotsBefore = null; }
    chromeBeforeLock = countChromeProcesses(safeChromeProcesses());

    if (options.skipDrain !== true) {
      drainResult = await drainBeforePerfWindow({
        lockPath: paths.lockPath,
        slotsDir: paths.slotsDir,
        timeoutMs: Math.min(timeoutMs, options.drainTimeoutMs === undefined ? timeoutMs : options.drainTimeoutMs),
        requireZeroChrome: options.requireZeroChrome !== false,
      });
      if (!drainResult.ok) {
        competingSlotsBefore = drainResult.lastSample ? drainResult.lastSample.activeSlots : competingSlotsBefore;
        bootErrors.push(`pre-lock drain timed out (lock/slots/chrome did not drain cleanly): ${JSON.stringify(drainResult.lastSample)}`);
      }
    }

    if (bootErrors.length === 0) {
      try { competingSlotsBefore = countActiveSlots(paths.slotsDir); } catch { competingSlotsBefore = null; }
      handle = await acquirePerfWindow({
        repoRoot,
        teamDir: options.teamDir,
        timeoutMs,
        owner: options.owner || 'air-perf',
        task: options.task || 'air-perf-harness',
        chromeBeforeLock: typeof chromeBeforeLock === 'number' ? chromeBeforeLock : 0,
      });
      competingSlotsBefore = handle.competingSlotsBefore;
      lockHeldThroughout = true;
      checkLockHealth();
    }

    if (handle) {
      preCpuNodeMs = measureNodeCpuMs(options.calibrationIterations || DEFAULT_CALIBRATION_ITERATIONS);

      browserLaunch = await launchChromeWithHardwareGpu({
        playwright: options.playwright || null,
        playwrightFrom: options.playwrightFrom,
        chromePath: options.chromePath,
        headless: options.headless,
        chromeArgs: options.chromeArgs,
      });
      browser = browserLaunch.browser || null;
      chromeVersion = browserLaunch.chromeVersion || null;
      if (!browserLaunch.ok || !browser) {
        bootErrors.push(`Chrome launch failed: ${browserLaunch.error || 'no browser instance'}`);
      } else {
        checkLockHealth();
        for (let r = 0; r < rounds; r += 1) {
          checkLockHealth();
          try {
            const ctx = await browser.newContext({
              viewport: (scenario.viewport || { width: 1280, height: 800 }),
              deviceScaleFactor: 1,
            });
            const page = await ctx.newPage();
            const pagePreCpu = await measureStablePageCpuMs(page, options.calibrationIterations || DEFAULT_CALIBRATION_ITERATIONS);
            if (r === 0) prePageCpuMs = pagePreCpu;

            const res = await measureScenario({
              browser,
              context: ctx,
              page,
              url,
              scenario,
              options: {
                ...options.measureOptions,
                calibrationIterations: options.calibrationIterations || DEFAULT_CALIBRATION_ITERATIONS,
                selector: options.selector || undefined,
                soakCycles: options.soakCycles !== undefined ? options.soakCycles : (scenario.soakCycles !== undefined ? scenario.soakCycles : 8),
                forceGcForMemory: options.forceGcForMemory,
              },
            });

            const pagePostCpu = await measureStablePageCpuMs(page, options.calibrationIterations || DEFAULT_CALIBRATION_ITERATIONS);
            if (r === rounds - 1) postPageCpuMs = pagePostCpu;

            if (r === 0 || !gpuInfo) {
              const info = await readWebglRenderer(page);
              if (info && info.renderer && info.renderer !== 'unknown') gpuInfo = info;
            }

            checkLockHealth();
            const foreignNow = await probeForeignChromeForBrowser(browser, ctx);
            if (typeof foreignNow === 'number') {
              foreignChromeObservedCount += 1;
              foreignChromeMax = foreignChromeMax === null ? foreignNow : Math.max(foreignChromeMax, foreignNow);
            }

            if (Array.isArray(res.pageErrors) && res.pageErrors.length > 0) {
              pageErrors.push(...res.pageErrors.map((e) => `[round ${r}] ${e}`));
            }
            if (Array.isArray(res.consoleErrors)) consoleErrors.push(...res.consoleErrors);

            roundResults.push({
              ...res,
              roundIndex: r,
              preRoundPageCpuMs: pagePreCpu,
              postRoundPageCpuMs: pagePostCpu,
            });
            await ctx.close().catch(() => {});
          } catch (err) {
            const msg = `round ${r} threw: ${err && err.message ? err.message : String(err)}`;
            pageErrors.push(msg);
            roundResults.push({
              roundIndex: r,
              measurementCompleted: false,
              timing: { bootPrewarmMs: null, mountMs: null, firstFrameMs: null, mountWallMs: null },
              frameStats: summarizeSamples([]),
              interaction: { eventCount: 0, clickToNextPaintMs: summarizeSamples([]) },
              idle: { rafCallbacksIn1s: null, layoutCountDelta: null, drawCallsDelta: null, cpuBusyMsIn2s: null },
              memory: null,
              cpu: { prePageCpuMs: null, postPageCpuMs: null },
              pageErrors: [msg],
              unverified: [msg],
            });
          }
        }

        if (!gpuInfo) {
          try {
            const ctx = await browser.newContext({ viewport: { width: 640, height: 480 } });
            const page = await ctx.newPage();
            await page.goto('about:blank');
            gpuInfo = await readWebglRenderer(page);
            await ctx.close();
          } catch (err) {
            bootErrors.push(`failed to read GPU renderer: ${err && err.message ? err.message : String(err)}`);
          }
        }

        postCpuNodeMs = measureNodeCpuMs(options.calibrationIterations || DEFAULT_CALIBRATION_ITERATIONS);
      }
    }
  } catch (err) {
    fatalError = err && err.message ? err.message : String(err);
    bootErrors.push(`fatal window error: ${fatalError}`);
  } finally {
    finishedAtMs = nowFn();
    if (handle) {
      try {
        const held = isPerfWindowLockHeld(handle);
        lockHeldThroughout = lockHeldThroughout && held;
      } catch {
        lockHeldThroughout = false;
      }
    }

    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
      browser = null;
    }
    if (browserLaunch && browserLaunch.browser) {
      browserLaunch.browser = null;
    }
    if (options.requireZeroChrome !== false && chromeBeforeLock === 0) {
      const waitDeadline = Date.now() + 10000;
      for (;;) {
        const n = countChromeProcesses(safeChromeProcesses());
        if (n === 0 || Date.now() >= waitDeadline) {
          chromeAfterClose = n;
          break;
        }
        await sleep(250);
      }
      if (chromeAfterClose !== 0) {
        bootErrors.push(`postChromeCount not zero after browser.close (postChromeCount=${chromeAfterClose})`);
      }
    }

    try { competingSlotsAfter = countActiveSlots(paths.slotsDir); } catch { competingSlotsAfter = null; }

    if (handle) {
      try { lockRel = releasePerfWindow(handle); } catch (err) {
        lockRel = { released: false, error: err && err.message ? err.message : String(err) };
      }
      releaseChecked = true;
    }

    if (server) {
      try { await server.close(); } catch { /* ignore */ }
      server = null;
    }
  }

  // Compute window CPU calibration from page calibration when available (same engine/process),
  // and also expose Node-side calibration for reference.
  const preCalibrationForGate = prePageCpuMs !== null ? prePageCpuMs : preCpuNodeMs;
  const postCalibrationForGate = postPageCpuMs !== null ? postPageCpuMs : postCpuNodeMs;
  const windowCpuDrift = computeCpuDrift(preCalibrationForGate, postCalibrationForGate);

  const measurementCompleted = roundResults.length === rounds
    && roundResults.every((r) => r && r.measurementCompleted === true);

  const summary = computeWindowSummary(roundResults, {
    cpuCalibration: {
      preNodeMs: preCpuNodeMs,
      postNodeMs: postCpuNodeMs,
      prePageMs: prePageCpuMs,
      postPageMs: postPageCpuMs,
      gateBasis: prePageCpuMs !== null && postPageCpuMs !== null ? 'page-cpu-calibration-ms' : 'node-cpu-calibration-ms',
      gateDrift: windowCpuDrift,
    },
  });

  const rendererString = gpuInfo && typeof gpuInfo.renderer === 'string' ? gpuInfo.renderer : null;
  const isHardwareGpu = isHardwareGpuRenderer(rendererString);

  const validity = evaluateWindowValidity({
    chromeLockHeld: lockHeldThroughout && lockMissingDuringRunCount === 0 && (handle ? true : false),
    competingSlotsBefore: typeof competingSlotsBefore === 'number' ? competingSlotsBefore : undefined,
    competingSlotsAfter: typeof competingSlotsAfter === 'number' ? competingSlotsAfter : undefined,
    preCpuMs: preCalibrationForGate === null || preCalibrationForGate === undefined ? undefined : preCalibrationForGate,
    postCpuMs: postCalibrationForGate === null || postCalibrationForGate === undefined ? undefined : postCalibrationForGate,
    cpuDriftTolerance,
    gpuRenderer: rendererString === null ? undefined : rendererString,
    requireHardwareGpu,
    bootErrors,
    pageErrors,
    measurementCompleted,
  });

  if (isHardwareGpuRenderer(rendererString) === false && requireHardwareGpu) {
    // Already recorded by evaluateWindowValidity; no duplicate needed.
  }

  const unverified = [];
  for (const r of roundResults) {
    if (Array.isArray(r.unverified)) {
      for (const u of r.unverified) {
        const tagged = `[round ${r.roundIndex}] ${u}`;
        if (!unverified.includes(tagged)) unverified.push(tagged);
      }
    }
  }
  for (const n of summary.timingNotes) unverified.push(n);

  // M16: per-phase cross-round summary + optional ABBA comparison. The ABBA
  // comparison is only emitted when the caller supplied `abbaRuns` (recorded
  // arm/timings pairs, programmatic API only -- the CLI records the plan only
  // and never produces abbaRuns; the paired executor is abba-runner.mjs); its
  // windowValid claim still requires this window to be valid, so a dirty
  // window stays reference-only.
  const phaseSummary = {};
  for (const field of PHASE_TIMING_FIELDS) phaseSummary[field] = summary.timing[field] || null;
  const abbaComparison = Array.isArray(options.abbaRuns)
    ? summarizeAbbaComparison(options.abbaRuns, {
      windowValid: validity.windowValid,
      minPairs: options.abbaMinPairs,
    })
    : null;

  const report = {
    schema: AIR_PERF_REPORT_SCHEMA,
    windowValid: validity.windowValid,
    windowValidReasons: validity.reasons,
    formalGate: false,
    formalGateNote: 'formalGate=false marks this report as NOT a formal milestone acceptance report; windowValid reflects whether this measurement window was clean/exclusive per air-perf protocol.',
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    scenario: {
      name: scenario.name || null,
      viewport: scenario.viewport || null,
      url,
    },
    gpu: {
      renderer: rendererString,
      vendor: gpuInfo && gpuInfo.vendor !== undefined ? gpuInfo.vendor : null,
      version: gpuInfo && gpuInfo.version !== undefined ? gpuInfo.version : null,
      shadingLanguageVersion: gpuInfo && gpuInfo.shadingLanguageVersion !== undefined ? gpuInfo.shadingLanguageVersion : null,
      hasDebugRendererInfo: Boolean(gpuInfo && gpuInfo.hasDebugRendererInfo),
      isHardwareGpu,
    },
    chrome: {
      path: browserLaunch ? browserLaunch.executablePath : resolveChromeExecutable({ chromePath: options.chromePath }),
      version: chromeVersion,
      usedHeadless: browserLaunch ? browserLaunch.usedHeadless : null,
      headlessFallbackUsed: browserLaunch ? Boolean(browserLaunch.headlessFallbackUsed) : false,
      headlessFallbackReason: browserLaunch ? browserLaunch.headlessFallbackReason : null,
      attempts: browserLaunch ? browserLaunch.attempts : [],
    },
    rounds: roundResults,
    summary,
    // M16 recorded-only per-phase summary (same values as summary.timing.*).
    phaseSummary,
    abbaPlan: options.abbaPlan && typeof options.abbaPlan === 'object' ? options.abbaPlan : null,
    abbaComparison,
    cpuCalibration: summary.cpuCalibration,
    lock: {
      teamDir: paths.teamDir,
      lockPath: paths.lockPath,
      markerPath: paths.markerPath,
      acquired: Boolean(handle),
      lockCreatedByWrapper: Boolean(handle),
      lockHeldThroughout: lockHeldThroughout && lockMissingDuringRunCount === 0,
      lockMissingDuringRunCount,
      lockReleased: releaseChecked && Boolean(lockRel && (lockRel.released === true || lockRel.lockExistsAfterRelease === false)),
      lockExistsAfterRelease: handle ? requireFsExists(paths.lockPath) : null,
      markerExistsAfterRelease: handle ? requireFsExists(paths.markerPath) : null,
      releasedPath: lockRel ? lockRel.releasedPath || null : null,
      releaseCode: lockRel ? lockRel.lockCode || null : null,
      markerReleaseCode: lockRel ? lockRel.markerCode || null : null,
      competingSlotsBefore,
      competingSlotsAfter,
      slotsBeforeLock: handle ? handle.slotsBeforeLock : competingSlotsBefore,
      preSlotsBeforeLock: competingSlotsBefore,
      chromeBeforeLock,
      chromeAfterClose,
      foreignChromeMax: foreignChromeMax,
      foreignChromeObservedCount,
      drain: drainResult,
    },
    errors: {
      bootErrors,
      pageErrors,
      consoleErrors,
      fatalError,
    },
    unverified,
  };

  return { report, windowValid: report.windowValid };
}

function requireFsExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return true;
  }
}

async function measureStablePageCpuMs(page, iterations) {
  // JIT warm-up (discarded) + median of 3 runs so pre/post are compared on the same JIT tier.
  const iters = iterations || DEFAULT_CALIBRATION_ITERATIONS;
  const target = pageOrNull(page);
  if (!target) return null;
  try {
    await target.evaluate(warmupCalibrationInPage, iters);
    await target.evaluate(warmupCalibrationInPage, iters);
    const vals = [];
    for (let i = 0; i < 3; i += 1) {
      const v = await target.evaluate(warmupCalibrationInPage, iters);
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) vals.push(v);
    }
    if (vals.length === 0) return null;
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  } catch {
    return null;
  }
}

function pageOrNull(p) {
  return p && typeof p.evaluate === 'function' ? p : null;
}

function warmupCalibrationInPage(iterations) {
  var n = typeof iterations === 'number' && isFinite(iterations) && iterations > 0 ? Math.floor(iterations) : 200000;
  var acc = 0x12345678 | 0;
  var start = performance.now();
  for (var i = 0; i < n; i += 1) {
    acc = Math.imul(acc ^ (i | 0), 0x5bd1e995) | 0;
    acc = (acc ^ (acc >>> 15)) | 0;
    acc = Math.imul(acc, 0x27d4eb2d) | 0;
  }
  var end = performance.now();
  window.__airPerfCalibChecksum = acc;
  return end - start;
}
