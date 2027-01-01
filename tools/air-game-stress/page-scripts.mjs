/**
 * Browser-side scripts for the real-game stress runner.
 *
 * - `buildStressInitScript()`: injected via Page.addScriptToEvaluateOnNewDocument
 *   BEFORE navigation. Pure browser JS (no imports, no TextEncoder/TextDecoder):
 *     * wraps requestAnimationFrame with pre-allocated Float64Array ring buffers
 *       (capacity RAF_RING_CAPACITY) recording callback duration and interval;
 *     * exposes `window.__stressRaf = { start(), stopAndSnapshot() }`;
 *     * collects window 'error' / 'unhandledrejection' into `window.__pageErrors`.
 * - Expression builders: self-contained IIFEs returning JSON strings, evaluated
 *   with Runtime.evaluate (returnByValue) and parsed in Node.
 */

export const RAF_RING_CAPACITY = 20000;
export const MAX_PAGE_ERRORS = 200;

export function buildStressInitScript() {
  return `(() => {
  if (window.__stressRafInstalled === true) return;
  window.__stressRafInstalled = true;
  var CAP = ${RAF_RING_CAPACITY};
  var cbDur = new Float64Array(CAP);
  var cbGap = new Float64Array(CAP);
  var head = 0;
  var total = 0;
  var lastCbStart = -1;
  var active = false;
  var windowStartTotal = 0;
  var windowStartTs = 0;
  var origRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  var origCaf = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;
  var perfNow = function () { return (window.performance && typeof window.performance.now === 'function') ? window.performance.now() : Date.now(); };
  if (origRaf) {
    window.requestAnimationFrame = function (cb) {
      if (typeof cb !== 'function') return origRaf(cb);
      var wrapped = function (ts) {
        var t0 = perfNow();
        try {
          return cb(ts);
        } finally {
          var t1 = perfNow();
          if (active) {
            var idx = head;
            cbDur[idx] = t1 - t0;
            cbGap[idx] = lastCbStart >= 0 ? (t0 - lastCbStart) : -1;
            head = (head + 1) % CAP;
            total += 1;
            lastCbStart = t0;
          }
        }
      };
      return origRaf(wrapped);
    };
  }
  if (origCaf) {
    window.cancelAnimationFrame = function (id) { return origCaf(id); };
  }
  window.__stressRaf = {
    start: function () {
      head = 0;
      total = 0;
      lastCbStart = -1;
      active = true;
      windowStartTotal = 0;
      windowStartTs = perfNow();
      return windowStartTs;
    },
    stopAndSnapshot: function () {
      var endTs = perfNow();
      active = false;
      var count = total < CAP ? total : CAP;
      var truncated = total > CAP;
      var first = total < CAP ? 0 : (head % CAP);
      var durs = new Array(count);
      var gaps = new Array(count);
      var i;
      for (i = 0; i < count; i += 1) {
        var idx = (first + i) % CAP;
        durs[i] = cbDur[idx];
        gaps[i] = cbGap[idx];
      }
      var intervals = [];
      for (i = 0; i < count; i += 1) {
        if (gaps[i] >= 0) intervals.push(gaps[i]);
      }
      return {
        t0: windowStartTs,
        t1: endTs,
        count: count,
        totalCallbacks: total,
        truncated: truncated,
        cbDur: durs,
        intervals: intervals
      };
    }
  };
  var errors = [];
  window.__pageErrors = errors;
  var push = function (s) {
    try {
      if (errors.length < ${MAX_PAGE_ERRORS}) errors.push(String(s).slice(0, 300));
      else if (errors.length === ${MAX_PAGE_ERRORS}) errors.push('...truncated');
    } catch (_e) { /* ignore */ }
  };
  window.addEventListener('error', function (e) {
    var msg = 'error: ' + ((e && e.message) ? e.message : 'unknown');
    if (e && e.filename) msg += ' @ ' + String(e.filename).slice(0, 160);
    push(msg);
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    var m = (r && typeof r === 'object' && r.message) ? r.message : String(r);
    push('unhandledrejection: ' + m);
  }, true);
})();`;
}

function wrap(payloadExpr) {
  return `(() => { try { var payload = (${payloadExpr}); return JSON.stringify(payload); } catch (e) { return JSON.stringify({ __evalError: String((e && e.message) || e) }); } })()`;
}

/** Audit adapter readiness / error state. */
export function exprAuditReady() {
  return wrap(`(() => {
    var ad = window.__auditAdapter || null;
    if (!ad) return { present: false, ready: false, error: null, renderedTextCount: 0 };
    return {
      present: true,
      ready: ad.ready === true,
      error: ad.error ? { name: ad.error.name || null, code: ad.error.code || null, message: String(ad.error.message || '').slice(0, 500) } : null,
      renderedTextCount: Array.isArray(ad.renderedText) ? ad.renderedText.length : 0
    };
  })()`);
}

/** Original DOM: visible enabled button matching regex; returns rect centre. */
export function exprFindStartButtonOrig(regexSrc) {
  return wrap(`(() => {
    var re = new RegExp(${JSON.stringify(regexSrc)});
    var sel = 'button, [role="button"], a.btn, .menu-btn, .mode-card, .level-card, [data-action], [data-act]';
    var nodes = Array.prototype.slice.call(document.querySelectorAll(sel));
    var best = null;
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      var txt = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!txt || !re.test(txt)) continue;
      if (el.disabled === true) continue;
      var r = el.getBoundingClientRect();
      if (!(r.width > 2 && r.height > 2)) continue;
      var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) continue;
      var area = r.width * r.height;
      if (!best || area > best.area) {
        best = { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, text: txt.slice(0, 120), tag: el.tagName, id: el.id || null, disabled: false, area: area };
      }
    }
    if (!best) return { ok: false, candidateCount: nodes.length };
    return best;
  })()`);
}

/** Audit: find renderedText entry whose text matches regex; rect centre. */
export function exprFindStartButtonAudit(regexSrc) {
  return wrap(`(() => {
    var re = new RegExp(${JSON.stringify(regexSrc)});
    var ad = window.__auditAdapter || null;
    var items = (ad && Array.isArray(ad.renderedText)) ? ad.renderedText : [];
    var sampleFields = items.length ? Object.keys(items[0]) : [];
    var sampleItems = items.slice(0, 3).map(function (it) { return { text: String(it && it.text || '').slice(0, 60), rect: Array.isArray(it && it.rect) ? it.rect.slice(0, 4) : null }; });
    var best = null;
    for (var i = 0; i < items.length; i += 1) {
      var it = items[i];
      var txt = String((it && it.text) || '').trim();
      if (!txt || !re.test(txt)) continue;
      var rect = it && it.rect;
      if (!Array.isArray(rect) || rect.length !== 4) continue;
      var x = Number(rect[0]); var y = Number(rect[1]); var w = Number(rect[2]); var h = Number(rect[3]);
      if (!(w > 0 && h > 0) || ![x, y, w, h].every(function (v) { return typeof v === 'number' && isFinite(v); })) continue;
      var area = w * h;
      if (!best || area > best.area) {
        best = { ok: true, x: x + w / 2, y: y + h / 2, text: txt.slice(0, 120), tag: 'renderedText', id: null, rect: [x, y, w, h], area: area };
      }
    }
    var out = best || { ok: false, itemCount: items.length };
    out.itemCount = items.length;
    out.sampleFields = sampleFields;
    out.sampleItems = sampleItems;
    return out;
  })()`);
}

/** Original DOM visible text (innerText). */
export function exprVisibleTextOrig() {
  return wrap(`(() => {
    var t = (document.body && document.body.innerText) ? document.body.innerText : '';
    return { text: String(t).slice(0, 20000) };
  })()`);
}

/** Audit rendered text (renderedText joined by newline). */
export function exprVisibleTextAudit() {
  return wrap(`(() => {
    var ad = window.__auditAdapter || null;
    var items = (ad && Array.isArray(ad.renderedText)) ? ad.renderedText : [];
    var lines = [];
    for (var i = 0; i < items.length && i < 800; i += 1) {
      var t = items[i] && items[i].text;
      if (typeof t === 'string' && t.length) lines.push(t);
    }
    var joined = lines.join('\\n');
    return { text: joined.slice(0, 20000), itemCount: items.length };
  })()`);
}

/** Page-visible text for an arm ('orig' | 'audit'). */
export function exprVisibleText(arm) {
  return arm === 'audit' ? exprVisibleTextAudit() : exprVisibleTextOrig();
}

/** Start rAF measurement; returns t0 (performance.now()). */
export function exprRafStart() {
  return wrap(`(() => {
    if (!window.__stressRaf) return { ok: false, t0: null, now: performance.now() };
    var t0 = window.__stressRaf.start();
    return { ok: true, t0: t0, now: performance.now() };
  })()`);
}

/** Stop rAF measurement; returns snapshot incl. cbDur and intervals arrays. */
export function exprRafStop() {
  return wrap(`(() => {
    if (!window.__stressRaf) return { ok: false, snapshot: null };
    return { ok: true, snapshot: window.__stressRaf.stopAndSnapshot(), now: performance.now() };
  })()`);
}

/** Page performance.now(). */
export function exprPerfNow() {
  return `(function(){ try { return String(performance.now()); } catch (e) { return 'NaN'; } })()`;
}

/** Collected page state: pageErrors + audit diagnostics (null for orig). */
export function exprPageState() {
  return wrap(`(() => {
    var a = window.__audit || null;
    var ad = window.__auditAdapter || null;
    var audit = null;
    if (a) {
      var lf = a.lastFrame || null;
      audit = {
        engine: a.engine || null,
        ready: a.ready === true,
        frameCount: typeof a.frameCount === 'number' ? a.frameCount : null,
        layoutCount: typeof a.layoutCount === 'number' ? a.layoutCount : null,
        drawnBoxes: typeof a.drawnBoxes === 'number' ? a.drawnBoxes : null,
        drawnTextRuns: typeof a.drawnTextRuns === 'number' ? a.drawnTextRuns : null,
        drawnGlyphs: typeof a.drawnGlyphs === 'number' ? a.drawnGlyphs : null,
        drawCalls: typeof a.drawCalls === 'number' ? a.drawCalls : null,
        nonBlankAlphaRatio: (a.nonBlankSample && typeof a.nonBlankSample.alphaPixelRatio === 'number') ? a.nonBlankSample.alphaPixelRatio : null,
        lastFrame: lf ? {
          frameMs: typeof lf.frameMs === 'number' ? lf.frameMs : null,
          layoutMs: typeof lf.layoutMs === 'number' ? lf.layoutMs : null,
          buildMs: typeof lf.buildMs === 'number' ? lf.buildMs : null,
          uploadMs: typeof lf.uploadMs === 'number' ? lf.uploadMs : null,
          drawMs: typeof lf.drawMs === 'number' ? lf.drawMs : null,
          instanceCount: typeof lf.instanceCount === 'number' ? lf.instanceCount : null,
          drawCalls: typeof lf.drawCalls === 'number' ? lf.drawCalls : null,
          textureUploads: typeof lf.textureUploads === 'number' ? lf.textureUploads : null
        } : null,
        timing: a.timing ? { bootPrewarmMs: a.timing.bootPrewarmMs ?? null, mountMs: a.timing.mountMs ?? null, firstFrameMs: a.timing.firstFrameMs ?? null } : null,
        error: a.error === undefined ? null : a.error,
        errorCount: typeof a.errorCount === 'number' ? a.errorCount : null,
        errorPhase: a.errorPhase === undefined ? null : a.errorPhase
      };
    }
    var adapter = null;
    if (ad) {
      adapter = {
        schema: ad.schema || null,
        kind: ad.kind || null,
        ready: ad.ready === true,
        error: ad.error ? { name: ad.error.name || null, code: ad.error.code || null, message: String(ad.error.message || '').slice(0, 400) } : null,
        renderedTextCount: Array.isArray(ad.renderedText) ? ad.renderedText.length : null
      };
    }
    return {
      href: location.href,
      title: document.title || '',
      readyState: document.readyState,
      pageErrors: Array.isArray(window.__pageErrors) ? window.__pageErrors.slice(0, 80) : null,
      audit: audit,
      adapter: adapter
    };
  })()`);
}
