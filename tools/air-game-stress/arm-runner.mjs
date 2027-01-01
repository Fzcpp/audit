/**
 * Per-arm execution for real-game stress runs: navigate, wait ready, enter
 * gameplay via CDP trusted input, measure the seeded trajectory window, and
 * assemble a fail-closed arm report.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateJson,
  captureScreenshot,
  getPerformanceMetrics,
  clickAt,
  mouseMove,
  keyDown,
  keyUp,
  pressEnter,
  sleep,
} from './chrome-session.mjs';
import {
  exprAuditReady,
  exprFindStartButtonOrig,
  exprFindStartButtonAudit,
  exprVisibleText,
  exprRafStart,
  exprRafStop,
  exprPageState,
} from './page-scripts.mjs';
import { GAME_PLANS } from './game-plans.mjs';
import { computeCpuMetrics, summarizeDispatch, summarizeRaf } from './metrics.mjs';
import { REQUIRED_METRIC_PATHS } from './gate.mjs';
import { computeMotionRatio, computeNonBlankRatio } from './image-metrics.mjs';

export const ENTER_MIN_MOTION = 0.002;
export const MAX_DISPATCH_DETAILS = 5000;

export function makeLines(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

export function hudSampleFrom(text) {
  return makeLines(text).filter((line) => /\d/.test(line)).slice(0, 20);
}

/** Pure visible-text detection: entry action text gone => gameplay entered. */
export function detectEnteredGameplay(text, plan) {
  const lines = makeLines(text);
  const flat = lines.join('\n');
  const entryRe = new RegExp(plan.entryTextRe);
  const menuRe = new RegExp(plan.menuTitleRe);
  const entryTextPresent = entryRe.test(flat);
  const menuTitlePresent = menuRe.test(flat);
  const entered = !entryTextPresent;
  const reasons = [];
  if (entryTextPresent) reasons.push(`entry action text (${plan.entryTextRe}) still present in visible text`);
  return { entered, entryTextPresent, menuTitlePresent, lineCount: lines.length, reasons };
}

function textOf(res) {
  return res && typeof res.text === 'string' ? res.text : null;
}

export async function navigateTo(cdp, sessionId, url) {
  await cdp.send('Page.navigate', { url }, sessionId);
}

export async function waitForReady(cdp, sessionId, arm, readyTimeoutMs, deadline) {
  const start = Date.now();
  let last = null;
  for (;;) {
    if (Date.now() > deadline) return { ok: false, reason: 'overall-deadline', elapsedMs: Date.now() - start, state: last };
    if (Date.now() - start > readyTimeoutMs) return { ok: false, reason: 'ready-timeout', elapsedMs: Date.now() - start, state: last };
    if (arm === 'audit') {
      const r = await evaluateJson(cdp, sessionId, exprAuditReady());
      last = r;
      if (r && r.present === true && r.ready === true) return { ok: true, elapsedMs: Date.now() - start, state: r };
      if (r && r.error) return { ok: false, reason: 'adapter-error', elapsedMs: Date.now() - start, state: r };
    } else {
      const r = await evaluateJson(cdp, sessionId, exprVisibleText('orig'));
      last = r;
      const hrefRes = await evaluateJson(cdp, sessionId, "JSON.stringify({ rs: document.readyState, href: location.href })");
      if (hrefRes && hrefRes.rs === 'complete' && typeof hrefRes.href === 'string' && hrefRes.href.startsWith('http')) {
        return { ok: true, elapsedMs: Date.now() - start, state: hrefRes };
      }
    }
    await sleep(150);
  }
}

async function findStartButton(cdp, sessionId, arm, plan, origStartRect) {
  const regexSrc = plan.clickTextRe;
  if (arm === 'audit') {
    const r = await evaluateJson(cdp, sessionId, exprFindStartButtonAudit(regexSrc));
    if (r && r.ok === true) {
      return { ok: true, x: r.x, y: r.y, text: r.text || null, source: 'audit-rendered-rect', itemCount: r.itemCount ?? null, sampleFields: r.sampleFields || null, sampleItems: r.sampleItems || null };
    }
    if (origStartRect && Number.isFinite(origStartRect.fracX) && Number.isFinite(origStartRect.fracY)) {
      return {
        ok: true,
        x: origStartRect.fracX * origStartRect.viewportW,
        y: origStartRect.fracY * origStartRect.viewportH,
        text: origStartRect.text || null,
        source: 'fallback-orig-rect',
        auditFind: r || null,
      };
    }
    return { ok: false, source: 'none', auditFind: r || null };
  }
  const r = await evaluateJson(cdp, sessionId, exprFindStartButtonOrig(regexSrc));
  if (r && r.ok === true) return { ok: true, x: r.x, y: r.y, text: r.text || null, source: 'orig-dom-rect' };
  return { ok: false, source: 'none', findResult: r || null };
}

/**
 * Enter gameplay with a shared strategy across arms: click matched button up
 * to plan.maxEntryClicks times (multi-screen menus), then Enter key fallback.
 * Every CDP action is guarded: a blocked renderer (e.g. a wedged audit frame)
 * is recorded in `entryError` and a best-effort screenshot is still captured.
 */
export async function enterGameplay(cdp, sessionId, { arm, plan, deadline, shotsDir, gameId, origStartRect, shotPrefix }) {
  const prefix = shotPrefix || `${gameId}-${arm}`;
  const entryErrors = [];
  let beforeShot = null;
  let beforeText = null;
  try { beforeShot = await withTimeout(captureScreenshot(cdp, sessionId), 8000, 'before-shot'); } catch (err) { entryErrors.push(`before-shot: ${errMsg(err)}`); }
  try { beforeText = textOf(await withTimeout(evaluateJson(cdp, sessionId, exprVisibleText(arm)), 8000, 'before-text')); } catch (err) { entryErrors.push(`before-text: ${errMsg(err)}`); }
  const log = [];
  let clicksUsed = 0;
  let usedEnter = false;
  let enteredGameplay = false;
  let enteredVia = null;
  let lastFind = null;
  let enteredShot = null;
  let afterText = null;
  let enterMotion = null;
  let detection = null;
  let startSource = null;
  let fallbackUsed = false;

  const observeAfter = async () => {
    let txt = null;
    try {
      txt = textOf(await withTimeout(evaluateJson(cdp, sessionId, exprVisibleText(arm)), 5000, 'observe-text'));
    } catch (err) { entryErrors.push(`text-eval: ${errMsg(err)}`); }
    let shot = null;
    try { shot = await withTimeout(captureScreenshot(cdp, sessionId), 5000, 'observe-shot'); } catch (err) { entryErrors.push(`shot: ${errMsg(err)}`); }
    if (txt !== null) afterText = txt;
    if (txt !== null) detection = detectEnteredGameplay(txt, plan);
    if (shot) {
      enteredShot = shot;
      if (beforeShot) {
        try { enterMotion = computeMotionRatio(beforeShot, shot, { step: 2 }).motionRatio; } catch { enterMotion = null; }
      }
    }
    if (detection && detection.entered && (enterMotion === null || enterMotion >= ENTER_MIN_MOTION)) {
      enteredGameplay = true;
      return true;
    }
    return false;
  };

  for (let i = 0; i < plan.maxEntryClicks; i += 1) {
    if (Date.now() > deadline) break;
    let find;
    try {
      find = await withTimeout(findStartButton(cdp, sessionId, arm, plan, origStartRect), 8000, 'find');
    } catch (err) { entryErrors.push(`find: ${errMsg(err)}`); break; }
    lastFind = find;
    if (!find.ok) break;
    if (find.source === 'fallback-orig-rect') fallbackUsed = true;
    if (!startSource) startSource = find.source;
    const clickStart = Date.now();
    let clickOk = true;
    try {
      await withTimeout(clickAt(cdp, sessionId, Number(find.x), Number(find.y)), 10000, 'entry-click');
    } catch (err) {
      clickOk = false;
      entryErrors.push(`click: ${errMsg(err)}`);
    }
    clicksUsed += 1;
    log.push({ action: 'click', x: find.x, y: find.y, text: find.text || null, source: find.source, clickOk, clickMs: Date.now() - clickStart });
    await sleep(plan.settleMs);
    if (await observeAfter()) { enteredVia = 'click'; break; }
    if (!clickOk) break;
  }

  if (!enteredGameplay && Date.now() < deadline) {
    usedEnter = true;
    log.push({ action: 'enter-key' });
    try {
      await withTimeout(pressEnter(cdp, sessionId), 10000, 'enter-key');
    } catch (err) { entryErrors.push(`enter-key: ${errMsg(err)}`); }
    await sleep(plan.settleMs);
    if (await observeAfter()) enteredVia = 'enter-key';
  }

  if (!enteredShot) {
    try { enteredShot = await withTimeout(captureScreenshot(cdp, sessionId), 5000, 'final-shot'); } catch (err) { entryErrors.push(`final-shot: ${errMsg(err)}`); }
  }
  if (afterText === null) {
    try { afterText = textOf(await withTimeout(evaluateJson(cdp, sessionId, exprVisibleText(arm)), 5000, 'final-text')); } catch (err) { entryErrors.push(`final-text: ${errMsg(err)}`); }
  }
  if (detection === null && afterText !== null) detection = detectEnteredGameplay(afterText, plan);

  const beforePath = path.join(shotsDir, `${prefix}-before.png`);
  const enteredPath = path.join(shotsDir, `${prefix}-entered.png`);
  if (beforeShot) fs.writeFileSync(beforePath, beforeShot);
  if (enteredShot) fs.writeFileSync(enteredPath, enteredShot);

  const initialDetection = beforeText !== null ? detectEnteredGameplay(beforeText, plan) : null;
  return {
    enteredGameplay,
    enteredVia,
    clicksUsed,
    usedEnter,
    log,
    lastFind,
    startSource,
    fallbackUsed,
    detection,
    beforeDetection: initialDetection,
    text: afterText,
    beforeText,
    motionRatio: enterMotion,
    enteredShot,
    beforeShot,
    enteredPath,
    beforePath,
    entryErrors,
  };
}

function errMsg(err) {
  return String(err && err.message ? err.message : err).slice(0, 200);
}

/** Race a promise against a timeout; never leaves an unhandled rejection. */
export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`${label || 'call'} timed out after ${ms}ms`));
    }, ms);
    if (timer.unref) timer.unref();
    Promise.resolve(promise).then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } },
    );
  });
}

async function dispatchEvents(cdp, sessionId, trajectory, t0Node, windowMs, deadline) {
  const lags = [];
  let truncated = false;
  let dispatched = 0;
  let aborted = false;
  for (const ev of trajectory) {
    if (Date.now() > deadline) { aborted = true; break; }
    const target = t0Node + Math.min(windowMs, Math.max(0, ev.atMs));
    const waitMs = target - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    const atSend = Date.now();
    try {
      if (ev.kind === 'key') {
        await withTimeout(keyDown(cdp, sessionId, ev), 8000, 'keyDown');
        await sleep(Math.min(ev.holdMs || 30, 120));
        await withTimeout(keyUp(cdp, sessionId, ev), 8000, 'keyUp');
      } else if (ev.kind === 'mouseMove') {
        await withTimeout(mouseMove(cdp, sessionId, ev.x, ev.y), 8000, 'mouseMove');
      } else if (ev.kind === 'mouseClick') {
        await withTimeout(cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ev.x, y: ev.y, button: 'none', buttons: 0 }, sessionId), 8000, 'click-move');
        await withTimeout(cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ev.x, y: ev.y, button: 'left', buttons: 1, clickCount: 1 }, sessionId), 8000, 'click-down');
        await sleep(Math.min(ev.holdMs || 30, 120));
        await withTimeout(cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ev.x, y: ev.y, button: 'left', buttons: 0, clickCount: 1 }, sessionId), 8000, 'click-up');
      } else {
        continue;
      }
    } catch (err) {
      lags.push({ atMs: ev.atMs, lagMs: null, error: String(err && err.message ? err.message : err).slice(0, 200) });
      aborted = true;
      break;
    }
    const lag = atSend - (t0Node + ev.atMs);
    if (lags.length < MAX_DISPATCH_DETAILS) lags.push(lag); else truncated = true;
    dispatched += 1;
  }
  return { lags, truncated, dispatched, aborted };
}

function unmeasuredFromReport(metrics) {
  const out = [];
  const get = (obj, p) => p.reduce((cur, k) => (cur && typeof cur === 'object' ? cur[k] : undefined), obj);
  for (const p of REQUIRED_METRIC_PATHS) {
    // REQUIRED_METRIC_PATHS are rooted at the arm report (`metrics.cpu...`);
    // here `metrics` is the inner metrics object, so drop the leading 'metrics'.
    const rel = p[0] === 'metrics' ? p.slice(1) : p;
    const v = get(metrics, rel);
    if (typeof v !== 'number' || !Number.isFinite(v)) out.push(p.join('.'));
  }
  if (!Array.isArray(metrics.pageErrors)) out.push('metrics.pageErrors');
  if (typeof metrics.renderedText !== 'string') out.push('metrics.renderedText');
  return out;
}

/**
 * Measure trajectory window and build the complete arm report.
 */
export async function runArm(cdp, sessionId, {
  arm, game, trajectory, windowMs, shotsDir, outDir, deadline, readyTimeoutMs, origStartRect, runIndex = 0, armRunIndex = 0,
}) {
  const plan = GAME_PLANS[game];
  const shotPrefix = armRunIndex > 0 ? `${game}-${arm}-r${armRunIndex}` : `${game}-${arm}`;
  const armsDirRel = path.relative(outDir, shotsDir).split(path.sep).join('/');
  const base = {
    game,
    arm,
    enteredGameplay: false,
    enteredVia: null,
    startPosSource: null,
    start: null,
    ready: null,
    metrics: null,
    shots: {},
    error: null,
  };
  try {
    if (arm === 'orig') {
      const ready = await waitForReady(cdp, sessionId, 'orig', readyTimeoutMs, deadline);
      base.ready = { ok: ready.ok, reason: ready.reason || null, elapsedMs: ready.elapsedMs };
      if (ready.ok) await sleep(3000);
    } else {
      const ready = await waitForReady(cdp, sessionId, 'audit', readyTimeoutMs, deadline);
      base.ready = { ok: ready.ok, reason: ready.reason || null, elapsedMs: ready.elapsedMs, state: ready.state || null };
      if (!ready.ok) {
        const failShot = await captureScreenshot(cdp, sessionId).catch(() => null);
        if (failShot) {
          const p = path.join(shotsDir, `${shotPrefix}-notready.png`);
          fs.writeFileSync(p, failShot);
          base.shots.notReady = `${armsDirRel}/${path.basename(p)}`;
        }
      }
    }

    if (base.ready && base.ready.ok) {
      const entryStarted = Date.now();
      const entry = await enterGameplay(cdp, sessionId, { arm, plan, deadline, shotsDir, gameId: game, origStartRect, shotPrefix });
      base.entryMs = Date.now() - entryStarted;
      const textForHud = entry.text || '';
      base.enteredGameplay = entry.enteredGameplay === true;
      base.enteredVia = entry.enteredVia;
      base.startPosSource = entry.startSource;
      base.start = {
        enteredGameplay: entry.enteredGameplay,
        enteredVia: entry.enteredVia,
        clicksUsed: entry.clicksUsed,
        usedEnter: entry.usedEnter,
        startSource: entry.startSource,
        fallbackUsed: entry.fallbackUsed === true,
        log: entry.log,
        lastFind: entry.lastFind,
        detection: entry.detection,
        beforeDetection: entry.beforeDetection,
        enterMotionRatio: entry.motionRatio,
        entryErrors: Array.isArray(entry.entryErrors) ? entry.entryErrors : [],
        visibleTextLength: textForHud.length,
        visibleTextSample: textForHud.slice(0, 600),
        menuTitlePresent: entry.detection ? entry.detection.menuTitlePresent : null,
        hudSample: hudSampleFrom(textForHud),
      };
      if (entry.entryErrors && entry.entryErrors.length && !base.error) base.error = entry.entryErrors.join('; ').slice(0, 500);
      if (fs.existsSync(entry.beforePath)) base.shots.before = `${armsDirRel}/${path.basename(entry.beforePath)}`;
      if (fs.existsSync(entry.enteredPath)) base.shots.entered = `${armsDirRel}/${path.basename(entry.enteredPath)}`;
      base.startText = entry.text;

      if (entry.enteredGameplay) {
        // ---- measurement window ----
        const metricsBefore = await withTimeout(getPerformanceMetrics(cdp, sessionId), 10000, 'metrics-before').catch(() => null);
        const t0Start = await withTimeout(evaluateJson(cdp, sessionId, exprRafStart()), 10000, 'raf-start').catch(() => null);
        const t0Node = Date.now();
        const startShot = await withTimeout(captureScreenshot(cdp, sessionId), 10000, 'start-shot').catch(() => null);
        const dispatch = await dispatchEvents(cdp, sessionId, trajectory, t0Node, windowMs, deadline);
        // Wait until window end (trajectory ends at windowMs).
        const remain = (t0Node + windowMs) - Date.now();
        if (remain > 0) await sleep(remain);
        const rafStop = await withTimeout(evaluateJson(cdp, sessionId, exprRafStop()), 15000, 'raf-stop').catch((err) => ({ __timeout: errMsg(err) }));
        const metricsAfter = await withTimeout(getPerformanceMetrics(cdp, sessionId), 15000, 'metrics-after').catch(() => null);
        const pageState = await withTimeout(evaluateJson(cdp, sessionId, exprPageState()), 15000, 'page-state').catch(() => null);
        const endTextRes = await withTimeout(evaluateJson(cdp, sessionId, exprVisibleText(arm)), 15000, 'end-text').catch(() => null);
        const endShot = await withTimeout(captureScreenshot(cdp, sessionId), 15000, 'end-shot').catch(() => null);

        const startPath = path.join(shotsDir, `${shotPrefix}-start.png`);
        const endPath = path.join(shotsDir, `${shotPrefix}-end.png`);
        if (startShot) fs.writeFileSync(startPath, startShot);
        if (endShot) fs.writeFileSync(endPath, endShot);
        if (startShot) base.shots.start = `${armsDirRel}/${path.basename(startPath)}`;
        if (endShot) base.shots.end = `${armsDirRel}/${path.basename(endPath)}`;

        const snap = rafStop && rafStop.snapshot ? rafStop.snapshot : null;
        const t0Page = t0Start && typeof t0Start.t0 === 'number' ? t0Start.t0 : null;
        const t1Page = snap && typeof snap.t1 === 'number' ? snap.t1 : null;
        const wallSec = (t0Page !== null && t1Page !== null && t1Page > t0Page) ? (t1Page - t0Page) / 1000 : null;

        const raf = summarizeRaf(snap, wallSec);
        const cpu = computeCpuMetrics(metricsBefore, metricsAfter, wallSec);
        const dispatchSummary = summarizeDispatch(dispatch.lags.filter((v) => typeof v === 'number'), dispatch.dispatched, dispatch.truncated);
        dispatchSummary.aborted = dispatch.aborted === true;
        dispatchSummary.errorCount = dispatch.lags.filter((v) => v && typeof v === 'object').length;

        let motion = null;
        if (startShot && endShot) {
          try { motion = computeMotionRatio(startShot, endShot, { step: 2 }).motionRatio; } catch { motion = null; }
        }
        let nonBlank = null;
        if (endShot) {
          try { nonBlank = computeNonBlankRatio(endShot, { step: 2 }).nonBlankRatio; } catch { nonBlank = null; }
        }

        const endText = textOf(endTextRes);
        const pageErrors = pageState && Array.isArray(pageState.pageErrors) ? pageState.pageErrors : null;
        const auditDiag = pageState && pageState.audit ? pageState.audit : null;
        const auditAdapter = pageState && pageState.adapter ? pageState.adapter : null;
        const renderedText = endText !== null ? endText : (arm === 'audit' && auditDiag !== null ? '' : null);

        const metrics = {
          cpu,
          raf,
          dispatch: dispatchSummary,
          motionRatio: motion,
          nonBlankRatio: nonBlank,
          pageErrors,
          renderedText: renderedText === null ? null : renderedText.slice(0, 4000),
          renderedTextLength: renderedText === null ? null : renderedText.length,
          hudSampleStart: hudSampleFrom(entry.text || ''),
          hudSampleEnd: endText !== null ? hudSampleFrom(endText) : null,
          hudChangedLineCount: (() => {
            const a = hudSampleFrom(entry.text || '');
            const b = endText !== null ? hudSampleFrom(endText) : [];
            const setB = new Set(b);
            return a.filter((line) => !setB.has(line)).length;
          })(),
          audit: auditDiag,
          auditAdapter,
          endOverlayDetected: endText !== null ? (/(本次结束|RUN OVER|再来一局|已暂停)/.test(endText) ? true : false) : null,
          unmeasuredFields: [],
        };
        metrics.unmeasuredFields = unmeasuredFromReport(metrics);
        base.metrics = metrics;
        base.window = {
          windowMs,
          t0Page,
          t1Page,
          wallSec,
          trajectoryEventCount: trajectory.length,
          ranToWindowEnd: !dispatch.aborted,
        };
        base.auditNote = arm === 'audit' ? {
          lastFrame: auditDiag ? auditDiag.lastFrame : null,
          frameCount: auditDiag ? auditDiag.frameCount : null,
          errorCount: auditDiag ? auditDiag.errorCount : null,
          error: auditDiag ? auditDiag.error : null,
        } : null;
      } else {
        // Not entered: still provide fail-closed empty metrics (all unmeasured).
        const emptyMetrics = {
          cpu: null,
          raf: null,
          dispatch: null,
          motionRatio: null,
          nonBlankRatio: null,
          pageErrors: null,
          renderedText: null,
          unmeasuredFields: [],
        };
        emptyMetrics.unmeasuredFields = unmeasuredFromReport(emptyMetrics);
        base.metrics = emptyMetrics;
      }
    } else {
      const emptyMetrics = {
        cpu: null, raf: null, dispatch: null, motionRatio: null, nonBlankRatio: null,
        pageErrors: null, renderedText: null, unmeasuredFields: [],
      };
      emptyMetrics.unmeasuredFields = unmeasuredFromReport(emptyMetrics);
      base.metrics = emptyMetrics;
      base.error = 'arm-not-ready';
    }
    base.enteredGameplay = base.enteredGameplay === true;
    base.selfReported = { enteredGameplay: base.enteredGameplay };
    return base;
  } catch (err) {
    base.error = String(err && err.message ? err.message : err).slice(0, 500);
    if (!base.metrics) {
      const emptyMetrics = {
        cpu: null, raf: null, dispatch: null, motionRatio: null, nonBlankRatio: null,
        pageErrors: null, renderedText: null, unmeasuredFields: [],
      };
      emptyMetrics.unmeasuredFields = unmeasuredFromReport(emptyMetrics);
      base.metrics = emptyMetrics;
    }
    base.enteredGameplay = false;
    base.selfReported = { enteredGameplay: false };
    return base;
  }
}
