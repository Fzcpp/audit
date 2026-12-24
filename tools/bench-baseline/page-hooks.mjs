export const BLOCK_SPECS = Object.freeze({
  'cold-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck', targetScreen: 'deck', capFrames: 60, capMs: 2400 },
  'cold-battle': { clickSel: '#start-battle', targetSel: '#screen-battle', targetScreen: 'battle', capFrames: 70, capMs: 3000 },
  'steady-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck', targetScreen: 'deck', capFrames: 60, capMs: 2400 },
  'steady-battle': { clickSel: '#start-battle', targetSel: '#screen-battle', targetScreen: 'battle', capFrames: 70, capMs: 3000 },
});

export const NAV_SPECS = Object.freeze({
  pause: { clickSel: '#pause-btn', targetSel: '#pause-modal' },
  quitToTitle: { clickSel: '#quit-battle-btn', targetSel: '#screen-title' },
});

/**
 * 自包含页内 hook 安装器：通过 page.addInitScript(installM34Hooks, opts) 注入。
 * 内部函数只引用 __m34Hooks 内成员与全局对象，不引用 Node 模块或模块闭包变量。
 */
export function installM34Hooks(opts) {
  const mode = opts && opts.mode === 'trace' ? 'trace' : 'bare';
  const seed = (Number(opts && opts.seed) >>> 0) || 1592594996;
  let state = seed >>> 0;
  Math.random = function () {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  if (mode === 'trace') {
    Object.defineProperty(globalThis, '__typoraLayoutTrace', { value: [], writable: true, configurable: true });
  } else {
    try { delete globalThis.__typoraLayoutTrace; } catch { /* ignore */ }
    try { globalThis.__typoraLayoutTrace = undefined; } catch { /* ignore */ }
  }

  const hooks = {
    mode,
    seed,
    specFor(block) {
      const specs = {
        'cold-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck' },
        'cold-battle': { clickSel: '#start-battle', targetSel: '#screen-battle' },
        'steady-deck': { clickSel: '[data-action="play"]', targetSel: '#screen-deck' },
        'steady-battle': { clickSel: '#start-battle', targetSel: '#screen-battle' },
      };
      if (specs[block]) return { block, ...specs[block] };
      if (block === 'pause') return { block, clickSel: '#pause-btn', targetSel: '#pause-modal' };
      if (block === 'quitToTitle') return { block, clickSel: '#quit-battle-btn', targetSel: '#screen-title' };
      throw new Error('unknown block ' + block);
    },
    doc() {
      const app = globalThis.__typora;
      return (app && app.dom && app.dom.window && app.dom.window.document) || document;
    },
    layoutBoxOf(n) {
      if (!n) return { x: 0, y: 0, w: 0, h: 0 };
      const l = n.layout || {};
      let x = Number(l.x) || 0;
      let y = Number(l.y) || 0;
      let w = Number(l.w) || 0;
      let h = Number(l.h) || 0;
      try {
        const r = n.getBoundingClientRect();
        if (r && Number.isFinite(r.x) && Number.isFinite(r.y)) {
          x = r.x;
          y = r.y;
          w = r.width;
          h = r.height;
        }
      } catch { /* fall back to layout */ }
      return {
        x: +x.toFixed(2),
        y: +y.toFixed(2),
        w: +w.toFixed(2),
        h: +h.toFixed(2),
      };
    },
    targetBusinessOk(targetSel) {
      const doc = hooks.doc();
      const el = doc.querySelector(targetSel);
      if (!el) return false;
      for (let cur = el; cur; cur = cur.parentElement) if (cur.hidden) return false;
      const l = el.layout || {};
      if (!(l.w > 0 && l.h > 0)) return false;
      if (targetSel === '#screen-deck') {
        const slots = doc.querySelector('#deck-slots');
        const n = slots ? (slots.children || slots._children || []).length : 0;
        return n >= 8;
      }
      if (targetSel === '#screen-battle') {
        const hand = doc.querySelector('#hand');
        const n = hand ? (hand.children || hand._children || []).length : 0;
        return n >= 4;
      }
      return true;
    },
    getPageReadback() {
      const doc = hooks.doc();
      const app = globalThis.__typora;
      const vis = (sel) => { const el = doc.querySelector(sel); return !!(el && !el.hidden); };
      const canvas = (app && app.canvas) || document.querySelector('canvas');
      const rect = canvas && canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
      const gl = app && app.gl;
      let gpuVendor = null;
      let gpuRenderer = null;
      try {
        const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) {
          gpuVendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
          gpuRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        }
      } catch { /* ignore */ }
      const countKids = (sel) => {
        const el = doc.querySelector(sel);
        return el ? (el.children || el._children || []).length : 0;
      };
      return {
        seed: hooks.seed,
        mode: hooks.mode,
        traceFlagTruthy: !!globalThis.__typoraLayoutTrace,
        traceLength: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : null,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        canvasWidth: canvas ? canvas.width : null,
        canvasHeight: canvas ? canvas.height : null,
        canvasCssRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        appViewport: app && app.viewport ? { width: app.viewport.width, height: app.viewport.height, dpr: app.viewport.dpr } : null,
        screens: { title: vis('#screen-title'), deck: vis('#screen-deck'), battle: vis('#screen-battle') },
        loadingHidden: !vis('#loading') || !!(doc.querySelector('#loading') && doc.querySelector('#loading').hidden),
        handChildCount: countKids('#hand'),
        deckSlotChildCount: countKids('#deck-slots'),
        gpuVendor,
        gpuRenderer,
        stats: app && app.stats ? { layouts: app.stats.layouts, paints: app.stats.paints } : null,
      };
    },
    prepareClickTarget(blockOrSpec) {
      const spec = typeof blockOrSpec === 'string' ? hooks.specFor(blockOrSpec) : blockOrSpec;
      const app = globalThis.__typora;
      if (!app || !app.root) throw new Error('__typora root not ready');
      const doc = hooks.doc();
      const btn = doc.querySelector(spec.clickSel);
      if (!btn) throw new Error('click target missing: ' + spec.clickSel);
      const b = hooks.layoutBoxOf(btn);
      const cRect = app.canvas.getBoundingClientRect();
      const targetEl = doc.querySelector(spec.targetSel);
      return {
        x: +(cRect.left + b.x + b.w / 2).toFixed(2),
        y: +(cRect.top + b.y + b.h / 2).toFixed(2),
        buttonBox: b,
        targetVisibleBefore: hooks.targetBusinessOk(spec.targetSel),
        targetBoxBefore: targetEl ? hooks.layoutBoxOf(targetEl) : null,
        statsLayouts: (app.stats && app.stats.layouts) || 0,
        traceStartIndex: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : 0,
      };
    },
    armClickWindow(blockOrSpec, preInfo, options) {
      const spec = typeof blockOrSpec === 'string' ? hooks.specFor(blockOrSpec) : blockOrSpec;
      const opts = options || {};
      const app = globalThis.__typora;
      const doc = hooks.doc();
      const btn = doc.querySelector(spec.clickSel);
      if (!btn || !app) throw new Error('arm failed: missing button or app');
      if (globalThis.__m34Win && globalThis.__m34Win.active && !globalThis.__m34Win.done) {
        throw new Error('previous click window still active');
      }

      const winState = {
        active: true,
        done: false,
        mode: hooks.mode,
        block: spec.block || blockOrSpec,
        clickSel: spec.clickSel,
        targetSel: spec.targetSel,
        capFrames: opts.capFrames || 60,
        capMs: opts.capMs || 2400,
        minFramesForPeak: opts.minFramesForPeak ?? 6,
        postSettleHoldMs: opts.postSettleHoldMs ?? 120,
        clickT0: null,
        clickSyncMs: null,
        clickCountOnButton: 0,
        pointerDownPerf: null,
        pointerUpStartPerf: null,
        pointerUpSyncMs: null,
        traceCursor: preInfo && preInfo.traceStartIndex || 0,
        traceEntries: [],
        rows: [],
        lastFrameSeen: app.lastFrame || null,
        prevLayouts: (app.stats && app.stats.layouts) || 0,
        prevPaints: (app.stats && app.stats.paints) || 0,
        quietStreak: 0,
        settled: false,
        settledPerf: null,
        settledAfterGlFinishPerf: null,
        rafIntervals: [],
        lastTickPerf: null,
        lastVisible: false,
        lastBusinessOk: false,
        lastTargetBox: null,
        cappedOut: false,
        timeoutStop: null,
        armedPerf: performance.now(),
        result: null,
      };
      globalThis.__m34Win = winState;

      const targetBusinessOk = () => hooks.targetBusinessOk(winState.targetSel);
      const layoutBoxOf = (n) => hooks.layoutBoxOf(n);

      const drainTrace = (rowIdx) => {
        if (winState.mode !== 'trace') return;
        const all = globalThis.__typoraLayoutTrace || [];
        while (winState.traceCursor < all.length) {
          const tr = all[winState.traceCursor];
          winState.traceCursor += 1;
          if (tr && typeof tr === 'object') {
            winState.traceEntries.push({
              row: rowIdx,
              kernelMs: Number(tr.kernelMs) || 0,
              prepMs: Number(tr.prepMs) || 0,
              buildMs: Number(tr.buildMs) || 0,
              textBatchMs: Number(tr.textBatchMs) || 0,
              applyMs: Number(tr.applyMs) || 0,
              wasmMs: Number(tr.wasmMs || tr.wasmCallMs) || 0,
              wasmCallMs: Number(tr.wasmCallMs) || 0,
              upserts: Number(tr.upserts) || 0,
              nodes: Number(tr.nodes) || 0,
            });
          }
        }
      };

      const origDispatch = btn.dispatchEvent;
      const wrappedDispatch = function (evt) {
        const type = evt && typeof evt === 'object' ? evt.type : String(evt || '');
        if (type === 'click' && !winState.clickCountOnButton) {
          winState.clickCountOnButton += 1;
          const t0 = performance.now();
          winState.clickT0 = t0;
          try {
            return origDispatch.call(this, evt);
          } finally {
            winState.clickSyncMs = +(performance.now() - t0).toFixed(3);
          }
        }
        return origDispatch.call(this, evt);
      };
      btn.dispatchEvent = wrappedDispatch;
      const restoreDispatch = () => {
        if (btn.dispatchEvent === wrappedDispatch) {
          try { delete btn.dispatchEvent; } catch { btn.dispatchEvent = origDispatch; }
          if (btn.dispatchEvent === wrappedDispatch) btn.dispatchEvent = origDispatch;
        }
      };

      const onPointerDown = () => {
        if (winState.pointerDownPerf === null) winState.pointerDownPerf = performance.now();
      };
      let upStartPending = false;
      const onPointerUpCapture = () => {
        if (winState.pointerUpStartPerf === null) {
          winState.pointerUpStartPerf = performance.now();
          upStartPending = true;
        }
      };
      const onPointerUpBubble = () => {
        if (upStartPending) {
          upStartPending = false;
          winState.pointerUpSyncMs = +(performance.now() - winState.pointerUpStartPerf).toFixed(3);
        }
      };
      window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
      window.addEventListener('pointerup', onPointerUpCapture, { capture: true, passive: true });
      window.addEventListener('pointerup', onPointerUpBubble, { capture: false, passive: true });

      const buildResult = (nowPerf) => {
        const t0 = winState.clickT0 !== null ? winState.clickT0 : (winState.pointerUpStartPerf ?? nowPerf);
        const rows = winState.rows;
        let peakIdx = -1;
        for (let i = 0; i < rows.length; i += 1) {
          if (peakIdx < 0 || rows[i].frameMs > rows[peakIdx].frameMs) peakIdx = i;
        }
        const peak = peakIdx >= 0 ? rows[peakIdx] : null;
        const peakTraceSum = { kernelMs: 0, prepMs: 0, buildMs: 0, textBatchMs: 0, applyMs: 0, wasmMs: 0, wasmCallMs: 0, traceCount: 0 };
        if (winState.mode === 'trace' && peakIdx >= 0) {
          for (const tr of winState.traceEntries) {
            if (tr.row === peakIdx) {
              peakTraceSum.kernelMs += tr.kernelMs;
              peakTraceSum.prepMs += tr.prepMs;
              peakTraceSum.buildMs += tr.buildMs;
              peakTraceSum.textBatchMs += tr.textBatchMs;
              peakTraceSum.applyMs += tr.applyMs;
              peakTraceSum.wasmMs += tr.wasmMs;
              peakTraceSum.wasmCallMs += tr.wasmCallMs;
              peakTraceSum.traceCount += 1;
            }
          }
          for (const k of ['kernelMs', 'prepMs', 'buildMs', 'textBatchMs', 'applyMs', 'wasmMs', 'wasmCallMs']) {
            peakTraceSum[k] = +peakTraceSum[k].toFixed(2);
          }
        }
        const intervals = winState.rafIntervals.filter((v) => v > 0);
        const q = (p) => {
          if (!intervals.length) return null;
          const s = [...intervals].sort((a, b) => a - b);
          const pos = (s.length - 1) * p;
          const lo = Math.floor(pos);
          const hi = Math.ceil(pos);
          return +(lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo)).toFixed(2);
        };
        const boxDeltaMax = (winState.lastTargetBox && preInfo && preInfo.targetBoxBefore)
          ? +Math.max(
              Math.abs(winState.lastTargetBox.x - preInfo.targetBoxBefore.x),
              Math.abs(winState.lastTargetBox.y - preInfo.targetBoxBefore.y),
              Math.abs(winState.lastTargetBox.w - preInfo.targetBoxBefore.w),
              Math.abs(winState.lastTargetBox.h - preInfo.targetBoxBefore.h),
            ).toFixed(3)
          : null;
        const businessOkNow = targetBusinessOk();
        return {
          mode: winState.mode,
          block: winState.block,
          clickSel: winState.clickSel,
          targetSel: winState.targetSel,
          t0: +t0.toFixed(3),
          t0Source: winState.clickT0 !== null ? 'shim-click-dispatch-pre-now' : 'pointerup-or-fallback',
          clickDispatchT0MinusPointerUpStartMs: (winState.clickT0 !== null && winState.pointerUpStartPerf !== null)
            ? +(winState.clickT0 - winState.pointerUpStartPerf).toFixed(3) : null,
          syncMs: winState.clickSyncMs !== null ? winState.clickSyncMs : (winState.pointerUpSyncMs ?? 0),
          syncFallbackToPointerUp: winState.clickSyncMs === null,
          clickCountOnButton: winState.clickCountOnButton,
          pointerDownToClickMs: (winState.clickT0 !== null && winState.pointerDownPerf !== null)
            ? +(winState.clickT0 - winState.pointerDownPerf).toFixed(3) : null,
          pointerUpSyncMs: winState.pointerUpSyncMs,
          rowT: peak ? +(peak.tPerf - t0).toFixed(3) : null,
          firstFrameT: rows.length ? +(rows[0].tPerf - t0).toFixed(3) : null,
          wallToSettled: winState.settledAfterGlFinishPerf !== null
            ? +(winState.settledAfterGlFinishPerf - t0).toFixed(3) : null,
          wallToSettledBeforeGlFinish: winState.settledPerf !== null ? +(winState.settledPerf - t0).toFixed(3) : null,
          settled: winState.settled,
          cappedOut: winState.cappedOut,
          wallObservedMs: +(nowPerf - t0).toFixed(3),
          peak: peak ? {
            frameMs: peak.frameMs,
            layoutMs: peak.layoutMs,
            paintMs: peak.paintMs,
            collectMs: peak.collectMs,
            drawMs: peak.drawMs,
            gpuMs: peak.gpuMs,
            runBuilds: peak.runBuilds,
            diagBackdropMs: peak.diagBackdropMs,
            diagBackdropN: peak.diagBackdropN,
            diagDrawCalls: peak.diagDrawCalls,
            syncLayoutMs: peak.syncLayoutMs,
            layoutKind: peak.layoutKind,
            layoutWho: peak.layoutWho,
            t: +(peak.tPerf - t0).toFixed(3),
          } : null,
          peakIndex: peakIdx,
          peakTraceSum,
          rows: rows.map((r, idx) => ({
            t: +(r.tPerf - t0).toFixed(3),
            frameMs: r.frameMs,
            layoutMs: r.layoutMs,
            paintMs: r.paintMs,
            collectMs: r.collectMs,
            drawMs: r.drawMs,
            layoutMsRow: r.layoutMs,
            runBuilds: r.runBuilds,
            layoutsDelta: r.layoutsDelta,
            visible: r.visible,
            index: idx,
          })),
          traceEntriesCount: winState.traceEntries.length,
          traceOnInPage: !!globalThis.__typoraLayoutTrace,
          assertOk: winState.settled ? winState.lastBusinessOk : businessOkNow,
          targetVisibleEnd: winState.lastVisible || businessOkNow,
          targetEndBox: winState.lastTargetBox || null,
          targetBoxBefore: (preInfo && preInfo.targetBoxBefore) || null,
          boxDeltaMax,
          rafInterval: {
            n: intervals.length,
            p50: q(0.5),
            p95: q(0.95),
            p99: q(0.99),
            over25: intervals.filter((v) => v > 25).length,
            over40: intervals.filter((v) => v > 40).length,
          },
        };
      };

      const finish = (nowPerf, cappedOut) => {
        if (winState.done) return;
        winState.done = true;
        winState.active = false;
        winState.cappedOut = !!cappedOut;
        winState.lastVisible = targetBusinessOk();
        winState.lastBusinessOk = winState.lastVisible;
        const tEl = doc.querySelector(winState.targetSel);
        if (tEl) winState.lastTargetBox = layoutBoxOf(tEl);
        restoreDispatch();
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('pointerup', onPointerUpCapture, true);
        window.removeEventListener('pointerup', onPointerUpBubble, false);
        if (winState.timeoutStop) clearTimeout(winState.timeoutStop);
        winState.result = buildResult(nowPerf);
      };

      const tick = () => {
        if (winState.done) return;
        const nowPerf = performance.now();
        if (winState.clickT0 === null) {
          if (nowPerf - winState.armedPerf > winState.capMs) {
            finish(nowPerf, true);
            return;
          }
          requestAnimationFrame(tick);
          return;
        }
        const t0 = winState.clickT0;
        if (winState.lastTickPerf !== null) winState.rafIntervals.push(+(nowPerf - winState.lastTickPerf).toFixed(2));
        winState.lastTickPerf = nowPerf;

        const lastFrame = app.lastFrame;
        const st = app.stats || { layouts: winState.prevLayouts, paints: winState.prevPaints };
        const layoutsDelta = st.layouts - winState.prevLayouts;
        const paintsDelta = st.paints - winState.prevPaints;
        const frameChanged = lastFrame && lastFrame !== winState.lastFrameSeen;

        let rowForThisTick = null;
        if (frameChanged) {
          winState.lastFrameSeen = lastFrame;
          rowForThisTick = {
            tPerf: nowPerf,
            frameMs: Number(lastFrame.frameMs) || 0,
            layoutMs: Number(lastFrame.layoutMs) || 0,
            paintMs: Number(lastFrame.paintMs) || 0,
            collectMs: Number(lastFrame.collectMs) || 0,
            drawMs: Number(lastFrame.drawMs) || 0,
            gpuMs: Number(lastFrame.gpuMs) || 0,
            runBuilds: Number(lastFrame.runBuilds) || 0,
            diagBackdropMs: Number(lastFrame.diagBackdropMs) || 0,
            diagBackdropN: Number(lastFrame.diagBackdropN) || 0,
            diagDrawCalls: Number(lastFrame.diagDrawCalls) || 0,
            syncLayoutMs: Number(lastFrame.syncLayoutMs) || 0,
            layoutKind: String(lastFrame.layoutKind || 'none'),
            layoutWho: String(lastFrame.layoutWho || ''),
            layoutsDelta,
          };
          const rowIdx = winState.rows.length;
          winState.rows.push(rowForThisTick);
          drainTrace(rowIdx);
        }

        const businessOk = targetBusinessOk();
        winState.lastVisible = businessOk;
        winState.lastBusinessOk = businessOk;
        const tEl = doc.querySelector(winState.targetSel);
        if (tEl) winState.lastTargetBox = layoutBoxOf(tEl);

        const noNewLayoutThisTick = layoutsDelta === 0 && (!rowForThisTick || rowForThisTick.layoutMs === 0);
        const noNewRunBuild = !rowForThisTick || rowForThisTick.runBuilds === 0;
        if (businessOk && noNewLayoutThisTick && noNewRunBuild) {
          winState.quietStreak += 1;
        } else {
          winState.quietStreak = 0;
        }
        winState.prevLayouts = st.layouts;
        winState.prevPaints = st.paints;

        if (!winState.settled && winState.quietStreak >= 4 && winState.rows.length >= winState.minFramesForPeak) {
          winState.settled = true;
          winState.settledPerf = nowPerf;
          try {
            if (app.gl && typeof app.gl.finish === 'function') app.gl.finish();
          } catch { /* ignore */ }
          winState.settledAfterGlFinishPerf = performance.now();
        }

        const elapsed = nowPerf - t0;
        if ((winState.settled && elapsed >= winState.postSettleHoldMs)) {
          finish(nowPerf, false);
          return;
        }
        if (elapsed >= winState.capMs || winState.rows.length >= winState.capFrames * 2) {
          finish(nowPerf, true);
          return;
        }
        requestAnimationFrame(tick);
      };
      winState.timeoutStop = setTimeout(() => finish(performance.now(), true), winState.capMs + 1500);
      requestAnimationFrame(tick);
      return { armed: true, buttonDispatchWrapped: btn.dispatchEvent === wrappedDispatch, x: preInfo?.x, y: preInfo?.y };
    },
    isWindowDone() {
      return !!(globalThis.__m34Win && globalThis.__m34Win.done);
    },
    collectWindowResult() {
      const w = globalThis.__m34Win;
      if (!w || !w.result) throw new Error('window result not ready');
      const r = w.result;
      globalThis.__m34Win = null;
      return r;
    },
    readNavVisible(sel) {
      const el = hooks.doc().querySelector(sel);
      return !!(el && !el.hidden);
    },
  };
  globalThis.__m34Hooks = hooks;
}
