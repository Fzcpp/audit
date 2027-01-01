/**
 * Browser-side JavaScript sources for Page.addScriptToEvaluateOnNewDocument and
 * Runtime.evaluate. Pure Web APIs, zero node: imports, zero TextEncoder/TextDecoder,
 * fixed-capacity TypedArray ring buffers only (never unbounded arrays of objects).
 */

export const RING_CAPACITY = 12000;
export const LONGTASK_CAPACITY = 4096;

export function buildInstrumentationInitScript() {
  const src = `
(function() {
  if (window.__stressInstrInstalled) return;
  window.__stressInstrInstalled = true;
  var CAP = ${RING_CAPACITY};
  var ts = new Float64Array(CAP);
  var dur = new Float64Array(CAP);
  var gap = new Float64Array(CAP);
  var cursor = 0;
  var count = 0;
  var rafCallbackCount = 0;
  var lastRafTs = NaN;
  var nowFn = function() { return performance.now(); };
  window.__stressRafStats = {
    capacity: CAP,
    getCount: function() { return count; },
    getCursor: function() { return cursor; },
    getRafCallbackCount: function() { return rafCallbackCount; },
    durAt: function(i) { return dur[i]; },
    tsAt: function(i) { return ts[i]; },
    gapAt: function(i) { return gap[i]; },
    snapshotRange: function(t1, t2) {
      var n = count < CAP ? count : CAP;
      var outDur = [];
      var outGap = [];
      var start = cursor - n;
      if (start < 0) start = 0;
      for (var k = 0; k < n; k++) {
        var idx = (start + k) % CAP;
        var t = ts[idx];
        if (t >= t1 && t <= t2) {
          outDur.push(dur[idx]);
          if (k > 0 && (start + k - 1) >= 0) outGap.push(gap[idx]);
        }
      }
      return { durations: outDur, gaps: outGap };
    },
    getCompletedCount: function() { return count; },
    snapshotSlice: function(idxStart, idxEnd) {
      var a = Math.max(0, Number(idxStart) || 0);
      var b = Math.max(a, Number(idxEnd) || 0);
      var outD = [];
      var outG = [];
      var oldest = cursor - (count < CAP ? count : CAP);
      for (var i = a; i < b; i++) {
        if (i < oldest) continue;
        var slot = ((i % CAP) + CAP) % CAP;
        if (i > oldest) {
          var prevSlot = (((i - 1) % CAP) + CAP) % CAP;
          outG.push(ts[slot] - ts[prevSlot]);
        }
        outD.push(dur[slot]);
      }
      return { durations: outD, gaps: outG };
    }
  };
  window.__pageErrors = [];
  var pushErr = function(s) {
    try {
      if (window.__pageErrors.length < 200) window.__pageErrors.push(String(s).slice(0, 1000));
    } catch (e) {}
  };
  var nativeRaf = window.requestAnimationFrame;
  if (typeof nativeRaf === 'function') {
    window.requestAnimationFrame = function(cb) {
      var wrapped = function(tsArg) {
        var start = nowFn();
        var prevLast = lastRafTs;
        lastRafTs = start;
        var slot = cursor % CAP;
        gap[slot] = (prevLast === prevLast) ? (start - prevLast) : 0;
        rafCallbackCount += 1;
        try {
          return cb.apply(this, arguments);
        } catch (err) {
          pushErr('raf-throw: ' + (err && err.message ? err.message : String(err)));
          throw err;
        } finally {
          dur[slot] = nowFn() - start;
          ts[slot] = start;
          cursor += 1;
          count += 1;
        }
      };
      return nativeRaf.call(window, wrapped);
    };
  }
  window.__stressLongTasks = {
    count: 0, totalMs: 0, maxMs: 0, supported: false,
    ts: new Float64Array(${LONGTASK_CAPACITY}),
    dur: new Float64Array(${LONGTASK_CAPACITY}),
    cursor: 0
  };
  try {
    var PO = window.PerformanceObserver;
    if (typeof PO === 'function') {
      var po = new PO(function(list) {
        try {
          var entries = list.getEntries();
          for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var d = Number(e.duration) || 0;
            var lt = window.__stressLongTasks;
            lt.count += 1;
            lt.totalMs += d;
            if (d > lt.maxMs) lt.maxMs = d;
            var idx = lt.cursor % ${LONGTASK_CAPACITY};
            lt.ts[idx] = Number(e.startTime) || nowFn();
            lt.dur[idx] = d;
            lt.cursor += 1;
          }
        } catch (err) {}
      });
      try { po.observe({ entryTypes: ['longtask'] }); window.__stressLongTasks.supported = true; }
      catch (e1) {
        try { po.observe({ type: 'longtask', buffered: true }); window.__stressLongTasks.supported = true; } catch (e2) {}
      }
    }
  } catch (e) {}
  window.addEventListener('error', function(ev) {
    pushErr('error: ' + (ev && ev.message ? ev.message : String(ev)) + ' (' + (ev && ev.filename ? ev.filename : '') + ':' + (ev && ev.lineno ? ev.lineno : 0) + ')');
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var r = ev && ev.reason;
    pushErr('unhandledrejection: ' + (r && r.stack ? r.stack : (r && r.message ? r.message : String(r))));
  });
})();
`;
  return src;
}
