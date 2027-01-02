/**
 * Runtime.evaluate expression builders for stress runner page reads.
 * Pure string builders (testable without a browser).
 */

function numOr(v, fallback = 'null') {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : fallback;
}

export function buildReadyProbeExpression(arm) {
  if (arm === 'audit') {
    return `JSON.stringify((function(){
      var a = window.__auditAdapter || null;
      var d = document.documentElement && document.documentElement.dataset ? document.documentElement.dataset.auditAdapterState : null;
      var bridgeReady = !!(window.__stressBridge && window.__stressBridge.ready);
      return {
        ready: !!(a && a.ready && bridgeReady),
        adapterReady: !!(a && a.ready),
        bridgeReady: bridgeReady,
        datasetState: d || null,
        error: (a && a.error) ? (a.error.message || String(a.error.code || a.error)) : null
      };
    })())`;
  }
  return `JSON.stringify((function(){
    var b = window.__stressBridge || null;
    return {
      ready: document.readyState === 'complete' && typeof window.__stressApi === 'object' && window.__stressApi !== null && !!(b && b.ready),
      readyState: document.readyState,
      hasApi: typeof window.__stressApi,
      bridgeReady: !!(b && b.ready),
      error: null
    };
  })())`;
}

export function buildHostBaselineExpression() {
  return `JSON.stringify((function(){
    var lt = window.__stressLongTasks || { count: 0, totalMs: 0, maxMs: 0 };
    return {
      t: performance.now(),
      completed: window.__stressRafStats ? window.__stressRafStats.getCompletedCount() : null,
      idx: window.__stressRafStats ? window.__stressRafStats.getRafCallbackCount() : null,
      rafRingCount: window.__stressRafStats ? window.__stressRafStats.getCount() : 0,
      ltCount: lt.count,
      ltTotalMs: lt.totalMs,
      ltMaxMs: lt.maxMs
    };
  })())`;
}

export function buildEndWindowExpression({ completedStart, baseline1, arm, windowStartPerfMs }) {
  const isAudit = arm === 'audit';
  return `JSON.stringify((function(){
    var t2Pre = performance.now();
    var lt = window.__stressLongTasks || { count: 0, totalMs: 0, maxMs: 0, ts: null, dur: null, cursor: 0 };
    var idx2 = window.__stressRafStats ? window.__stressRafStats.getCompletedCount() : null;
    var completed1 = ${numOr(completedStart, '0')};
    var ranges = (window.__stressRafStats && idx2 !== null)
      ? window.__stressRafStats.snapshotSlice(completed1, idx2)
      : { durations: [], gaps: [] };
    var ltWinCount = 0;
    var ltWinTotalMs = 0;
    var ltWinMaxMs = null;
    if (typeof lt.cursor === 'number' && lt.ts && lt.dur) {
      var n = lt.cursor < ${4096} ? lt.cursor : ${4096};
      var start = lt.cursor - n;
      if (start < 0) start = 0;
      for (var i = 0; i < n; i++) {
        var k = (start + i) % ${4096};
        var ts = lt.ts[k];
        if (ts >= ${numOr(windowStartPerfMs, '-1')} && ts <= t2Pre) {
          ltWinCount += 1;
          ltWinTotalMs += lt.dur[k];
          if (ltWinMaxMs === null || lt.dur[k] > ltWinMaxMs) ltWinMaxMs = lt.dur[k];
        }
      }
    }
    var renderedRaw = (window.__auditAdapter && Array.isArray(window.__auditAdapter.renderedText)) ? window.__auditAdapter.renderedText : [];
    var renderedStrings = [];
    for (var r = 0; r < renderedRaw.length; r++) {
      var item = renderedRaw[r];
      if (typeof item === 'string') renderedStrings.push(item);
      else if (item && typeof item.text === 'string') renderedStrings.push(item.text);
    }
    var bridge = window.__stressBridge || null;
    var diag = window.__audit || null;
    var domSeqEl = document.getElementById('stress-hud-seq');
    var domHashEl = document.getElementById('stress-hud-hash');
    var domClickEl = document.getElementById('stress-clicks');
    var isAuditArm = ${isAudit ? 'true' : 'false'};
    var expectedTokens = (isAuditArm && bridge && Array.isArray(bridge.tokens))
      ? bridge.tokens.slice()
      : ((window.__stressApi && typeof window.__stressApi.getExpectedTokens === 'function') ? window.__stressApi.getExpectedTokens() : []);
    var prevTokens = (isAuditArm && bridge && Array.isArray(bridge.prevTokens))
      ? bridge.prevTokens.slice()
      : ((window.__stressApi && typeof window.__stressApi.getPreviousExpectedTokens === 'function') ? window.__stressApi.getPreviousExpectedTokens() : []);
    var bodyBg = '';
    try { bodyBg = getComputedStyle(document.body).backgroundColor || ''; } catch (e) {}
    var hudLagMs = null;
    if (isAuditArm) {
      var mH = null;
      for (var ri = 0; ri < renderedStrings.length && mH === null; ri++) {
        var mm = /(?:^|[^0-9A-Za-z])H-([0-9]{1,9})-([0-9a-zA-Z]{1,8})(?![0-9A-Za-z])/.exec(renderedStrings[ri]);
        if (mm) mH = Number(mm[1]);
      }
      if (mH !== null && window.__stressBridge && typeof window.__stressBridge.getSeqAgeMs === 'function') {
        try { hudLagMs = window.__stressBridge.getSeqAgeMs(mH); } catch (e) { hudLagMs = null; }
      }
    } else if (window.__stressBridge && typeof window.__stressBridge.getSeqAgeMs === 'function') {
      try {
        var domSeqNum = Number(String(domSeqEl ? domSeqEl.textContent : '').replace(/^S-/, ''));
        if (isFinite(domSeqNum)) hudLagMs = window.__stressBridge.getSeqAgeMs(domSeqNum);
      } catch (e) { hudLagMs = null; }
    }
    var bodyInnerText = (!isAuditArm && document.body) ? String(document.body.innerText || '') : '';
    return {
      t2Pre: t2Pre,
      idx2: idx2,
      rafDurations: ranges.durations.slice(0, 12000),
      rafGaps: ranges.gaps.slice(0, 12000),
      longTasks: {
        countWindow: ltWinCount,
        totalMsWindow: ltWinTotalMs,
        maxMsWindow: ltWinMaxMs,
        scalarCountDelta: lt.count - (${numOr(baseline1 ? baseline1.ltCount : null, 'NaN')}),
        scalarTotalDeltaMs: lt.totalMs - (${numOr(baseline1 ? baseline1.ltTotalMs : null, 'NaN')}),
        supported: !!lt.supported
      },
      pageErrors: Array.isArray(window.__pageErrors) ? window.__pageErrors.slice(0, 200) : [],
      scriptErrors: Array.isArray(window.__stressScriptErrors) ? window.__stressScriptErrors.slice(0, 200) : [],
      consoleErrorsNote: null,
      expectedTokens: Array.isArray(expectedTokens) ? expectedTokens.slice(0, 8).map(String) : [],
      prevExpectedTokens: Array.isArray(prevTokens) ? prevTokens.slice(0, 8).map(String) : [],
      domSeqText: isAuditArm ? (bridge ? String(bridge.seqText || '') : '') : (domSeqEl ? String(domSeqEl.textContent || '') : ''),
      domHashText: isAuditArm ? (bridge ? String(bridge.hashText || '') : '') : (domHashEl ? String(domHashEl.textContent || '') : ''),
      domClicksText: isAuditArm ? (bridge ? String(bridge.clicksText || '') : '') : (domClickEl ? String(domClickEl.textContent || '') : ''),
      renderedText: isAuditArm ? renderedStrings : (bodyInnerText ? bodyInnerText.split('\\n') : []),
      domHudDirectMatch: isAuditArm ? null : (!!bridge && String(domSeqEl ? domSeqEl.textContent : '') === String(bridge.seqText)),
      audit: {
        hasAuditAdapter: !!window.__auditAdapter,
        adapterReady: !!(window.__auditAdapter && window.__auditAdapter.ready),
        adapterError: (window.__auditAdapter && window.__auditAdapter.error) ? String(window.__auditAdapter.error.message || window.__auditAdapter.error.code || window.__auditAdapter.error) : null,
        frameCount: diag && typeof diag.frameCount === 'number' ? diag.frameCount : null,
        drawnBoxes: diag && typeof diag.drawnBoxes === 'number' ? diag.drawnBoxes : null,
        lastFrame: diag && diag.lastFrame && typeof diag.lastFrame === 'object' ? {
          frameMs: typeof diag.lastFrame.frameMs === 'number' ? diag.lastFrame.frameMs : null,
          layoutMs: typeof diag.lastFrame.layoutMs === 'number' ? diag.lastFrame.layoutMs : null,
          drawMs: typeof diag.lastFrame.drawMs === 'number' ? diag.lastFrame.drawMs : null,
          buildMs: typeof diag.lastFrame.buildMs === 'number' ? diag.lastFrame.buildMs : null
        } : null,
        errorCount: diag && typeof diag.errorCount === 'number' ? diag.errorCount : null
      },
      bodyBackgroundColor: bodyBg,
      hudLagMs: (typeof hudLagMs === 'number' && isFinite(hudLagMs)) ? hudLagMs : null
    };
  })())`;
}

export function buildInputLatencyPromiseExpression(arm) {
  const isAudit = arm === 'audit';
  return `(new Promise(function(resolve) {
    var isAuditArm = ${isAudit ? 'true' : 'false'};
    var hostW = (window.__stressHostState && window.__stressHostState.hostWindow) ? window.__stressHostState.hostWindow : window;
    var perf = hostW.performance || performance;
    var bridge = window.__stressBridge || null;
    var before = isAuditArm
      ? (bridge && typeof bridge.clicks === 'number' ? bridge.clicks : null)
      : (parseInt(String((document.getElementById('stress-clicks')||{}).textContent || '').replace(/[^0-9]/g, ''), 10) || 0);
    if (typeof before !== 'number' || !isFinite(before)) { resolve({ hitMs: null, before: before, target: null, reason: 'before-unreadable' }); return; }
    var target = before + 1;
    var t0 = perf.now();
    var polls = 0;
    function check() {
      polls += 1;
      var now = perf.now();
      var hit = false;
      try {
        if (!isAuditArm) {
          var el = document.getElementById('stress-clicks');
          hit = !!el && String(el.textContent || '') === 'C:' + target;
        } else {
          var rt = (window.__auditAdapter && Array.isArray(window.__auditAdapter.renderedText)) ? window.__auditAdapter.renderedText : [];
          var needle = 'C:' + target;
          for (var i = 0; i < rt.length; i++) {
            var s = typeof rt[i] === 'string' ? rt[i] : (rt[i] && typeof rt[i].text === 'string' ? rt[i].text : '');
            var pos = s.indexOf(needle);
            while (pos !== -1) {
              var after = s.charAt(pos + needle.length);
              if (!(after >= '0' && after <= '9')) { hit = true; break; }
              pos = s.indexOf(needle, pos + 1);
            }
            if (hit) break;
          }
        }
      } catch (e) {}
      if (hit) { resolve({ hitMs: now - t0, before: before, target: target, polls: polls }); return; }
      if (now - t0 >= 6000) { resolve({ hitMs: null, before: before, target: target, polls: polls, timeout: true }); return; }
      var to = hostW.setTimeout || setTimeout;
      to(check, 16);
    }
    check();
  }))`;
}

export function buildInputProbeStatusExpression() {
  return `JSON.stringify((function(){
    var p = window.__ilProbe;
    if (!p) return { active: false, hitMs: null, polls: 0 };
    return { active: !!p.active, hitMs: (typeof p.hitMs === 'number' && isFinite(p.hitMs) ? p.hitMs : null), target: p.target, polls: p.polls };
  })())`;
}

export function buildScriptErrorDigestExpression() {
  return `JSON.stringify({
    pageErrors: Array.isArray(window.__pageErrors) ? window.__pageErrors.slice(0, 50) : [],
    scriptErrors: Array.isArray(window.__stressScriptErrors) ? window.__stressScriptErrors.slice(0, 50) : [],
    adapterError: (window.__auditAdapter && window.__auditAdapter.error) ? String(window.__auditAdapter.error.message || window.__auditAdapter.error.code || window.__auditAdapter.error) : null
  })`;
}
