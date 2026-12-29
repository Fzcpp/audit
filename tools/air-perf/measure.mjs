/**
 * Core scenario measurement (browser page measurement under an already-held window).
 *
 * Timing semantics (explicitly separated, never guessed):
 * - bootPrewarmMs / mountMs / firstFrameMs:
 *     read from window.__audit.timing (or scenario.marks via performance.getEntriesByName).
 *     Returns null + unverifiedReasons when absent; NEVER fabricated from navigationStart.
 * - mountWallMs (distinct wall-clock fallback field):
 *     performance.now() observed at the first poll after navigation when window.__audit.ready === true
 *     (or scenario.readySelector becomes visible). Wall-clock approximation, not engine mountMs.
 * - frameStats: adjacent rAF timestamp deltas collected by init-script rAF sampler while
 *     beginSamples()/endSamples() is active during the scenario interaction window.
 * - interaction.clickToNextPaintMs: for each real page.mouse.click(x, y), captures the browser's
 *     trusted input timestamp (performance.now() in capture listener on pointerdown/click),
 *     then takes the timestamp of the second rAF after that input event (compositor frame submit).
 *     Sample = paintDoneAt - inputAt.
 * - idle: 2s idle window counting rAF callbacks in first 1s, window.__audit.layoutCount /
 *     drawCalls / frameCount deltas (null when counter absent), and LongTask busy ms (also named
 *     cpuBusyMsIn2s, with explicit basis 'longtask-duration-sum').
 * - memory: CDP Runtime.getHeapUsage usedSize before/after soak cycles.
 *     Default (forceGcForMemory=true) reports post-GC retained slope (HeapProfiler.collectGarbage
 *     before after-snapshot and each soak checkpoint when supported) AND un-GC'd allocation slope
 *     side-by-side, explicitly labelled via basis fields.
 */

import { summarizeSamples, percentile, computeSlope } from './pure-stats.mjs';
import {
  installPerfProbeInit,
  runPageCalibration,
  readTimingMarksInPage,
  readPerfProbeSnapshotInPage,
  beginPerfSamplesInPage,
  endPerfSamplesInPage,
  prepareClickTargetInPage,
  readClickToPaintSampleInPage,
  readIdleWindowInPage,
} from './page-probes.mjs';
import { readWebglRendererInPage } from './gpu-check.mjs';

const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_CALIBRATION_ITERATIONS = 200000;

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

async function safeEvaluate(page, fn, arg, onError) {
  if (!page || typeof page.evaluate !== 'function') {
    if (typeof onError === 'function') onError(new Error('page.evaluate is unavailable'));
    return undefined;
  }
  try {
    return await page.evaluate(fn, arg);
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return undefined;
  }
}

export async function runPageCalibrationMs(page, iterations = DEFAULT_CALIBRATION_ITERATIONS) {
  const ms = await safeEvaluate(page, runPageCalibration, iterations);
  return numOrNull(ms);
}

export async function readWebglRenderer(page) {
  const info = await safeEvaluate(page, readWebglRendererInPage);
  if (!info || typeof info !== 'object') {
    return {
      renderer: 'unknown',
      vendor: null,
      version: null,
      hasDebugRendererInfo: false,
      webgl2: false,
      isHardwareGpu: false,
      readError: 'page.evaluate(readWebglRendererInPage) returned no object',
    };
  }
  return info;
}

async function installProbesOnPage(context, page) {
  if (context && typeof context.addInitScript === 'function') {
    await context.addInitScript(installPerfProbeInit);
  }
  await safeEvaluate(page, installPerfProbeInit);
}

function attachErrorCollectors(page) {
  const pageErrors = [];
  const consoleErrors = [];
  if (page && typeof page.on === 'function') {
    page.on('pageerror', (err) => {
      pageErrors.push(err && err.message ? String(err.message) : String(err));
    });
    page.on('console', (msg) => {
      try {
        if (msg && typeof msg.type === 'function' && msg.type() === 'error') {
          consoleErrors.push(typeof msg.text === 'function' ? msg.text() : String(msg));
        }
      } catch { /* ignore */ }
    });
  }
  return { pageErrors, consoleErrors };
}

async function runPrewarmSteps(page, steps, unverifiedReasons) {
  if (!Array.isArray(steps)) return { ran: 0 };
  let ran = 0;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    try {
      if (typeof step.clickSelector === 'string' && step.clickSelector && page.locator) {
        await page.locator(step.clickSelector).first().click({ timeout: step.timeoutMs || 5000 });
      } else if (typeof step.clickSelector === 'string' && step.clickSelector && typeof page.click === 'function') {
        await page.click(step.clickSelector, { timeout: step.timeoutMs || 5000 });
      } else if (typeof step.expr === 'string' && step.expr.trim()) {
        await page.evaluate(step.expr);
      }
      if (step.waitMs > 0) await page.waitForTimeout(step.waitMs);
      ran += 1;
    } catch (err) {
      unverifiedReasons.push(`prewarm step failed: ${err && err.message ? err.message : String(err)}`);
    }
  }
  return { ran };
}

async function readTimingFromPage(page, scenario) {
  const markConfig = scenario && scenario.marks ? scenario.marks : null;
  const raw = await safeEvaluate(page, readTimingMarksInPage, markConfig);
  if (!raw || typeof raw !== 'object' || !raw.timing) {
    return {
      timing: {
        bootPrewarmMs: null, mountMs: null, firstFrameMs: null, mountWallMs: null,
        frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
        glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null,
      },
      hasAuditTiming: false,
      auditReady: false,
      readFailed: true,
    };
  }
  return { ...raw, readFailed: false };
}

function delay(page, ms) {
  if (page && typeof page.waitForTimeout === 'function') return page.waitForTimeout(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function measureInteractions(page, interactions, options) {
  const clickSamples = [];
  const perSelector = [];
  const unverified = [];
  if (!Array.isArray(interactions) || interactions.length === 0) {
    return {
      interaction: {
        eventDurationsP95: null,
        eventCount: 0,
        clickToNextPaintMs: summarizeSamples(clickSamples),
        perSelector: [],
      },
      unverified: ['scenario.interactions is empty or missing; clickToNextPaintMs has 0 click samples'],
      clickSamples,
    };
  }

  for (const item of interactions) {
    if (!item || typeof item.selector !== 'string' || !item.selector) continue;
    const rounds = typeof item.rounds === 'number' && item.rounds > 0
      ? Math.floor(item.rounds)
      : (typeof options.interactionRounds === 'number' && options.interactionRounds > 0 ? options.interactionRounds : 8);
    const selectorSamples = [];
    for (let r = 0; r < rounds; r += 1) {
      let prep;
      try {
        prep = await page.evaluate(prepareClickTargetInPage, item.selector);
      } catch (err) {
        unverified.push(`interaction target ${item.selector} evaluate failed: ${err && err.message ? err.message : String(err)}`);
        break;
      }
      if (!prep || !prep.found) {
        unverified.push(`interaction selector "${item.selector}" not found or has zero bounding box`);
        break;
      }
      try {
        if (page.mouse && typeof page.mouse.click === 'function') {
          await page.mouse.click(prep.x, prep.y);
        } else if (typeof page.click === 'function') {
          await page.click(item.selector, { timeout: 3000 });
        } else {
          unverified.push('page.mouse.click is unavailable');
          break;
        }
        const sample = await page.evaluate(readClickToPaintSampleInPage, prep.prevSeq);
        if (sample && sample.measured === true && numOrNull(sample.sampleMs) !== null) {
          selectorSamples.push(sample.sampleMs);
          clickSamples.push(sample.sampleMs);
        } else {
          unverified.push(`click-to-paint sample not observed on round ${r} for ${item.selector}: ${sample && sample.reason ? sample.reason : 'unknown'}`);
        }
        if (item.expectSelector && page.waitForSelector) {
          await page.waitForSelector(item.expectSelector, { timeout: 1500, state: 'attached' }).catch(() => null);
        }
      } catch (err) {
        unverified.push(`interaction click error for ${item.selector}: ${err && err.message ? err.message : String(err)}`);
      }
      if (options.interactionGapMs !== 0) {
        await delay(page, options.interactionGapMs === undefined ? 60 : options.interactionGapMs);
      }
    }
    perSelector.push({ selector: item.selector, rounds, clickToNextPaintMs: summarizeSamples(selectorSamples) });
  }

  const snapshot = await safeEvaluate(page, readPerfProbeSnapshotInPage);
  const eventDurations = snapshot && Array.isArray(snapshot.eventDurations) ? snapshot.eventDurations : [];
  const eventP95 = eventDurations.length > 0 ? percentile(eventDurations, 95) : null;
  if (eventDurations.length === 0) {
    unverified.push('PerformanceObserver event durations >=16ms not observed (eventCount counts long interaction entries; p95=null when none exceed durationThreshold)');
  }

  return {
    interaction: {
      eventDurationsP95: eventP95,
      eventCount: eventDurations.length,
      clickEventCount: clickSamples.length,
      clickToNextPaintMs: summarizeSamples(clickSamples),
      perSelector,
    },
    unverified,
    clickSamples,
  };
}

async function measureMemory(page, context, options, unverified) {
  const cycles = typeof options.soakCycles === 'number' && Number.isFinite(options.soakCycles) && options.soakCycles >= 0
    ? Math.floor(options.soakCycles)
    : 0;
  const forceGc = options.forceGcForMemory === undefined ? true : options.forceGcForMemory === true;
  const soakInteractions = Array.isArray(options.soakSelectors) && options.soakSelectors.length > 0
    ? options.soakSelectors
    : (Array.isArray(options.interactions) ? options.interactions.map((i) => i && i.selector).filter(Boolean) : []);

  let cdp = null;
  let cdpFailed = null;
  try {
    if (context && typeof context.newCDPSession === 'function' && page) {
      cdp = await context.newCDPSession(page);
    }
  } catch (err) {
    cdpFailed = err && err.message ? err.message : String(err);
  }
  if (!cdp || typeof cdp.send !== 'function') {
    unverified.push(`CDP Runtime.getHeapUsage unavailable${cdpFailed ? ': ' + cdpFailed : ''}; memory fields set to null`);
    return {
      beforeHeapBytes: null,
      afterHeapBytes: null,
      retainedSlopeBytesPerCycle: null,
      unretainedSlopeBytesPerCycle: null,
      slopeBytesPerCycle: null,
      slopeBasis: 'unavailable',
      forceGcForMemory: forceGc,
      gcSupported: false,
      gcPerformed: false,
      cycles,
      heapUsedSamplesRetained: [],
      heapUsedSampleCycles: [],
      checkpointCount: 0,
      unverified: true,
    };
  }

  let gcSupported = false;
  let gcPerformed = false;
  async function tryGc() {
    if (!forceGc) return false;
    try {
      await cdp.send('HeapProfiler.collectGarbage');
      gcSupported = true;
      gcPerformed = true;
      return true;
    } catch {
      return false;
    }
  }

  async function readUsedSize() {
    try {
      const usage = await cdp.send('Runtime.getHeapUsage');
      if (usage && typeof usage.usedSize === 'number' && Number.isFinite(usage.usedSize)) return usage.usedSize;
      return null;
    } catch {
      return null;
    }
  }

  await tryGc();
  const beforeHeapBytes = await readUsedSize();
  const checkpointXs = [];
  const retainedYs = [];
  if (beforeHeapBytes !== null) {
    checkpointXs.push(0);
    retainedYs.push(beforeHeapBytes);
  }

  for (let c = 1; c <= cycles; c += 1) {
    for (const sel of soakInteractions.slice(0, 2)) {
      try {
        const prep = await page.evaluate(prepareClickTargetInPage, sel);
        if (prep && prep.found && page.mouse && typeof page.mouse.click === 'function') {
          await page.mouse.click(prep.x, prep.y);
        }
      } catch { /* continue soak */ }
    }
    await delay(page, options.soakCyclePauseMs === undefined ? 40 : options.soakCyclePauseMs);
    if (forceGc) await tryGc();
    const used = await readUsedSize();
    if (used !== null) {
      checkpointXs.push(c);
      retainedYs.push(used);
    }
  }

  if (forceGc) await tryGc();
  const afterHeapBytes = await readUsedSize();
  if (afterHeapBytes !== null && (checkpointXs.length === 0 || checkpointXs[checkpointXs.length - 1] !== cycles)) {
    checkpointXs.push(cycles);
    retainedYs.push(afterHeapBytes);
  }

  const retainedSlope = computeSlope(checkpointXs, retainedYs);
  const unretainedSlope = cycles >= 1 && beforeHeapBytes !== null && afterHeapBytes !== null
    ? (afterHeapBytes - beforeHeapBytes) / cycles
    : null;

  if (beforeHeapBytes === null || afterHeapBytes === null) {
    unverified.push('CDP Runtime.getHeapUsage returned invalid usedSize');
  }
  if (forceGc && !gcSupported) {
    unverified.push('forceGcForMemory=true requested but CDP HeapProfiler.collectGarbage unavailable; slope is non-GC');
  }

  return {
    beforeHeapBytes,
    afterHeapBytes,
    slopeBytesPerCycle: retainedSlope,
    retainedSlopeBytesPerCycle: retainedSlope,
    unretainedSlopeBytesPerCycle: unretainedSlope,
    slopeBasis: forceGc && gcSupported ? 'post-gc-retained-heap' : 'non-gc-used-heap',
    forceGcForMemory: forceGc,
    gcSupported,
    gcPerformed,
    cycles,
    heapUsedSamplesRetained: retainedYs,
    heapUsedSampleCycles: checkpointXs,
    checkpointCount: checkpointXs.length,
    unverified: beforeHeapBytes === null || afterHeapBytes === null,
  };
}

/**
 * Measure one scenario on an already-open page in `browser`.
 * Accepts `browser` (Playwright Browser) or a pre-opened `context`+`page` (useful for mocks).
 */
export async function measureScenario({ browser, context: inputContext, page: inputPage, url, scenario = {}, options = {} } = {}) {
  const unverifiedReasons = [];
  const viewport = scenario && scenario.viewport && typeof scenario.viewport.width === 'number' && typeof scenario.viewport.height === 'number'
    ? { width: scenario.viewport.width, height: scenario.viewport.height }
    : DEFAULT_VIEWPORT;

  let context = inputContext || null;
  let page = inputPage || null;
  let ownContext = false;
  let ownPage = false;

  if (!context && browser && typeof browser.newContext === 'function') {
    context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    ownContext = true;
  }
  if (context && typeof context.newPage === 'function' && !page) {
    page = await context.newPage();
    ownPage = true;
  }

  const errors = page ? attachErrorCollectors(page) : { pageErrors: ['page unavailable'], consoleErrors: [] };
  const startedAt = Date.now();
  let measurementCompleted = false;
  let timingResult = {
    timing: {
      bootPrewarmMs: null, mountMs: null, firstFrameMs: null, mountWallMs: null,
      frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
      glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null,
    },
  };
  let frameSamples = [];
  let probeSnapshot = null;
  let interactionResult = {
    interaction: {
      eventDurationsP95: null,
      eventCount: 0,
      clickEventCount: 0,
      clickToNextPaintMs: summarizeSamples([]),
      perSelector: [],
    },
    unverified: [],
  };
  let idleResult = {
    windowMs: null,
    rafCallbacksIn1s: null,
    layoutCountDelta: null,
    drawCallsDelta: null,
    frameCountDelta: null,
    cpuBusyMsIn2s: null,
    cpuBusyBasis: 'longtask-duration-sum',
    missingCounters: ['probe-unavailable'],
  };
  let memoryResult = null;
  let prePageCpuMs = numOrNull(options.prePageCpuMs);
  let postPageCpuMs = numOrNull(options.postPageCpuMs);

  try {
    if (!page) {
      unverifiedReasons.push('no page available to measure');
    } else {
      await installProbesOnPage(context, page);

      if (url && typeof page.goto === 'function') {
        const navStartedAt = Date.now();
        await page.goto(url, { waitUntil: options.waitUntil || 'load', timeout: options.navTimeoutMs || 30000 });
        const navWallMs = Date.now() - navStartedAt;
        timingResult.navWallMs = navWallMs;
      }

      const readySelector = (scenario && scenario.readySelector) || options.readySelector || null;
      const readyTimeoutMs = options.readyTimeoutMs || 15000;
      let readyObserved = false;
      try {
        if (readySelector && typeof page.waitForSelector === 'function') {
          await page.waitForSelector(readySelector, { timeout: readyTimeoutMs, state: 'attached' });
          readyObserved = true;
        } else if (typeof page.waitForFunction === 'function') {
          await page.waitForFunction(() => {
            var a = window.__audit;
            if (a && typeof a === 'object' && a.ready === true) return true;
            if (a && typeof a === 'object' && a.ready !== undefined) return false;
            return document.readyState === 'complete';
          }, { timeout: readyTimeoutMs, polling: 25 });
          readyObserved = true;
        }
      } catch {
        unverifiedReasons.push('page ready condition not observed within timeout');
      }

      timingResult = await readTimingFromPage(page, scenario);
      if (!readyObserved) {
        // Explicit fallback: mountWallMs recorded as performance.now() when read happened after load,
        // labelled with auditReady flag so callers see whether __audit.ready was true.
        const wallFallback = await safeEvaluate(page, () => {
          var a = window.__audit;
          return a && a.ready === true ? performance.now() : null;
        });
        if (numOrNull(wallFallback) !== null) {
          timingResult.timing.mountWallMs = wallFallback;
        }
      }
      if (!timingResult.timing || timingResult.timing.bootPrewarmMs === null) {
        unverifiedReasons.push('bootPrewarmMs missing: window.__audit.timing.bootPrewarmMs and prewarm marks absent');
      }
      if (!timingResult.timing || timingResult.timing.mountMs === null) {
        unverifiedReasons.push('mountMs missing: window.__audit.timing.mountMs and mount marks absent (see separate mountWallMs wall-clock field)');
      }
      if (!timingResult.timing || timingResult.timing.firstFrameMs === null) {
        unverifiedReasons.push('firstFrameMs missing: window.__audit.timing.firstFrameMs and __audit.lastFrame.frameMs absent');
      }

      if (prePageCpuMs === null) {
        prePageCpuMs = await runPageCalibrationMs(page, options.calibrationIterations);
      }

      await runPrewarmSteps(page, scenario && scenario.prewarmSteps, unverifiedReasons);
      await safeEvaluate(page, beginPerfSamplesInPage);

      const interactions = scenario && Array.isArray(scenario.interactions)
        ? scenario.interactions
        : (options.selector ? [{ selector: options.selector, action: 'click' }] : []);

      interactionResult = await measureInteractions(page, interactions, options);
      unverifiedReasons.push(...interactionResult.unverified);

      await safeEvaluate(page, endPerfSamplesInPage);
      probeSnapshot = await safeEvaluate(page, readPerfProbeSnapshotInPage);
      frameSamples = probeSnapshot && Array.isArray(probeSnapshot.frames)
        ? probeSnapshot.frames.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
        : [];
      if (frameSamples.length === 0) {
        unverifiedReasons.push('no adjacent rAF frame intervals collected during sampling window (rAF inactive or headless throttled)');
      }

      if (options.skipIdle !== true) {
        const idleMs = options.idleDurationMs === undefined ? 2000 : options.idleDurationMs;
        const idleErrors = [];
        const rawIdle = await safeEvaluate(page, readIdleWindowInPage, idleMs, (e) => idleErrors.push(e && e.message ? e.message : String(e)));
        if (rawIdle && typeof rawIdle === 'object') {
          idleResult = rawIdle;
          if (Array.isArray(rawIdle.missingCounters) && rawIdle.missingCounters.length > 0) {
            unverifiedReasons.push(`idle counters missing on window.__audit: ${rawIdle.missingCounters.join(', ')} (returned as null, never 0)`);
          }
        } else {
          unverifiedReasons.push(`idle measurement evaluate failed or returned non-object${idleErrors.length ? ': ' + idleErrors.join('; ') : ''}`);
        }
      } else {
        unverifiedReasons.push('idle measurement skipped by options.skipIdle');
      }

      memoryResult = await measureMemory(page, context, {
        ...options,
        soakCycles: options.soakCycles !== undefined
          ? options.soakCycles
          : (scenario && scenario.soakCycles !== undefined ? scenario.soakCycles : 10),
        interactions,
      }, unverifiedReasons);

      if (postPageCpuMs === null) {
        postPageCpuMs = await runPageCalibrationMs(page, options.calibrationIterations);
      }
      measurementCompleted = true;
    }
  } finally {
    if (ownPage && page && typeof page.close === 'function') {
      try { await page.close(); } catch { /* ignore */ }
    }
    if (ownContext && context && typeof context.close === 'function') {
      try { await context.close(); } catch { /* ignore */ }
    }
  }

  const timing = timingResult && timingResult.timing
    ? {
      bootPrewarmMs: numOrNull(timingResult.timing.bootPrewarmMs),
      mountMs: numOrNull(timingResult.timing.mountMs),
      firstFrameMs: numOrNull(timingResult.timing.firstFrameMs),
      mountWallMs: numOrNull(timingResult.timing.mountWallMs),
      // M16 per-phase last-frame timings (finite >= 0 or honest null; a phase
      // the page never published stays null, never a fabricated 0).
      frameMs: numOrNull(timingResult.timing.frameMs),
      layoutMs: numOrNull(timingResult.timing.layoutMs),
      layoutRan: typeof timingResult.timing.layoutRan === 'boolean' ? timingResult.timing.layoutRan : null,
      planMs: numOrNull(timingResult.timing.planMs),
      buildMs: numOrNull(timingResult.timing.buildMs),
      glUploadMs: numOrNull(timingResult.timing.glUploadMs) ?? numOrNull(timingResult.timing.uploadMs),
      drawMs: numOrNull(timingResult.timing.drawMs),
      backdropMs: numOrNull(timingResult.timing.backdropMs),
    }
    : {
      bootPrewarmMs: null, mountMs: null, firstFrameMs: null, mountWallMs: null,
      frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
      glUploadMs: null, drawMs: null, backdropMs: null,
    };

  return {
    name: (scenario && scenario.name) || options.name || 'scenario',
    url: url || null,
    timing,
    timingSemantics: {
      semanticTimingSource: timingResult.hasAuditTiming ? 'window.__audit.timing' : 'performance-marks-or-null',
      mountWallMsDefinition: 'performance.now() at observation after load when __audit.ready===true; wall-clock approximation, distinct from mountMs',
    },
    frameStats: summarizeSamples(frameSamples),
    samples: {
      framesMs: frameSamples,
      clickToNextPaintMs: Array.isArray(interactionResult.clickSamples) ? interactionResult.clickSamples : [],
    },
    longTasks: {
      count: probeSnapshot && Array.isArray(probeSnapshot.longTasks) ? probeSnapshot.longTasks.length : null,
      totalMs: probeSnapshot && Array.isArray(probeSnapshot.longTasks) ? probeSnapshot.longTasks.reduce((a, b) => a + b, 0) : null,
      observerReady: Boolean(probeSnapshot && probeSnapshot.observerReady),
    },
    interaction: interactionResult.interaction,
    idle: {
      rafCallbacksIn1s: idleResult.rafCallbacksIn1s ?? null,
      layoutCountDelta: idleResult.layoutCountDelta ?? null,
      drawCallsDelta: idleResult.drawCallsDelta ?? null,
      frameCountDelta: idleResult.frameCountDelta ?? null,
      cpuBusyMsIn2s: idleResult.cpuBusyMsIn2s ?? null,
      cpuBusyBasis: idleResult.cpuBusyBasis || 'longtask-duration-sum',
      windowMs: idleResult.windowMs ?? null,
      missingCounters: idleResult.missingCounters || [],
    },
    memory: memoryResult,
    cpu: {
      prePageCpuMs: numOrNull(prePageCpuMs),
      postPageCpuMs: numOrNull(postPageCpuMs),
    },
    pageErrors: Array.isArray(errors.pageErrors) ? errors.pageErrors.slice() : [],
    consoleErrors: Array.isArray(errors.consoleErrors) ? errors.consoleErrors.slice() : [],
    unverified: Array.from(new Set(unverifiedReasons)),
    measurementCompleted,
    durationMs: Date.now() - startedAt,
  };
}

export { installPerfProbeInit, runPageCalibration };
