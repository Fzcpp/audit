/**
 * Browser-injected probe functions. Every exported function here MUST be self-contained
 * (no outer closure / module-scope references) so Playwright can serialize it into the page.
 * Verified by unit tests that execute each function inside an isolated node:vm context.
 */

export function installPerfProbeInit() {
  if (typeof window === 'undefined') return;
  if (window.__airPerf && window.__airPerf.__installed) return;

  var MAX_FRAMES = 5000;
  var MAX_EVENTS = 2000;
  var MAX_INPUTS = 64;
  var MAX_RAF_TS = 64;

  var nativeRaf = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : null;

  var state = {
    __installed: true,
    frames: [],
    longTasks: [],
    events: [],
    marks: {},
    observerReady: false,
    sampling: false,
    rafTicks: 0,
    pageRafCallbacks: 0,
    lastInputAt: null,
    inputSeq: 0,
    inputs: [],
    rafTimestamps: [],
  };
  window.__airPerf = state;

  function pushBounded(arr, value, maxLen) {
    arr.push(value);
    if (arr.length > maxLen) arr.splice(0, arr.length - maxLen);
  }

  if (nativeRaf) {
    var tick = function (ts) {
      state.rafTicks += 1;
      var t = typeof ts === 'number' && isFinite(ts) ? ts : performance.now();
      pushBounded(state.rafTimestamps, t, MAX_RAF_TS);
      if (state.sampling) {
        var prev = state.rafTimestamps.length >= 2 ? state.rafTimestamps[state.rafTimestamps.length - 2] : null;
        if (prev !== null) {
          var dt = t - prev;
          if (isFinite(dt) && dt >= 0) pushBounded(state.frames, dt, MAX_FRAMES);
        }
      }
      nativeRaf(tick);
    };
    nativeRaf(tick);

    var origRaf = window.requestAnimationFrame;
    if (typeof origRaf === 'function') {
      window.requestAnimationFrame = function (cb) {
        if (typeof cb !== 'function') return origRaf.apply(window, arguments);
        return origRaf.call(window, function (ts) {
          state.pageRafCallbacks += 1;
          return cb(ts);
        });
      };
    }
  }

  function onInput(ev) {
    var t = performance.now();
    state.lastInputAt = t;
    state.inputSeq += 1;
    pushBounded(state.inputs, { seq: state.inputSeq, inputAt: t, type: ev && ev.type ? String(ev.type) : '' }, MAX_INPUTS);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pointerdown', onInput, { capture: true, passive: true });
    window.addEventListener('mousedown', onInput, { capture: true, passive: true });
    window.addEventListener('click', onInput, { capture: true, passive: true });
  }

  if (typeof window.PerformanceObserver === 'function') {
    try {
      var ltObserver = new window.PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var i = 0; i < entries.length; i += 1) {
          pushBounded(state.longTasks, {
            startTime: entries[i].startTime,
            duration: entries[i].duration,
          }, MAX_EVENTS);
        }
      });
      ltObserver.observe({ type: 'longtask', buffered: true });
      state.observerReady = true;
    } catch (e) { /* longtask unsupported */ }

    try {
      var evObserver = new window.PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var i = 0; i < entries.length; i += 1) {
          pushBounded(state.events, {
            name: entries[i].name,
            duration: entries[i].duration,
            startTime: entries[i].startTime,
            processingStart: entries[i].processingStart,
          }, MAX_EVENTS);
        }
      });
      evObserver.observe({ type: 'event', durationThreshold: 16, buffered: true });
      state.observerReady = true;
    } catch (e) { /* event timing unsupported */ }
  }

  state.beginSamples = function () {
    state.frames = [];
    state.sampling = true;
  };
  state.endSamples = function () {
    state.sampling = false;
    return state.frames.slice();
  };
  state.resetInputTracking = function () {
    state.inputSeq += 1;
    state.inputs = [];
    state.lastInputAt = null;
  };
}

export function runPageCalibration(iterations) {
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

export function readTimingMarksInPage(markConfig) {
  function finiteNonNeg(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 ? v : null;
  }
  function markTime(name) {
    if (!name || typeof name !== 'string') return null;
    try {
      var entries = performance.getEntriesByName(name);
      if (entries && entries.length > 0) {
        var t = entries[entries.length - 1].startTime;
        return typeof t === 'number' && isFinite(t) ? t : null;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  var audit = (typeof window.__audit === 'object' && window.__audit) ? window.__audit : null;
  var t = audit && audit.timing && typeof audit.timing === 'object' ? audit.timing : null;
  var lastFrame = audit && audit.lastFrame && typeof audit.lastFrame === 'object' ? audit.lastFrame : null;

  var bootPrewarmMs = t ? finiteNonNeg(t.bootPrewarmMs) : null;
  var mountMs = t ? finiteNonNeg(t.mountMs) : null;
  var firstFrameMs = t ? finiteNonNeg(t.firstFrameMs) : null;
  if (firstFrameMs === null && t) firstFrameMs = finiteNonNeg(t.firstFrameMsAfterMount);
  if (firstFrameMs === null && lastFrame) firstFrameMs = finiteNonNeg(lastFrame.frameMs);

  var marks = markConfig && typeof markConfig === 'object' ? markConfig : {};
  var prewarmStart = markTime(marks.prewarmStart || 'prewarmStart');
  var mountStart = markTime(marks.mountStart || 'mountStart');
  var mountEnd = markTime(marks.mountEnd || 'mountEnd');
  if (bootPrewarmMs === null && prewarmStart !== null && mountStart !== null && mountStart >= prewarmStart) {
    bootPrewarmMs = mountStart - prewarmStart;
  }
  if (mountMs === null && mountStart !== null && mountEnd !== null && mountEnd >= mountStart) {
    mountMs = mountEnd - mountStart;
  }

  var auditReady = audit ? audit.ready === true : false;
  var mountWallMs = auditReady ? finiteNonNeg(performance.now()) : null;

  // M16 per-phase last-frame timings: read the boot/runtime mirrors the same
  // way the sample runner does (flat lastFrame, timing summary, nested
  // lastFrame.timing). Unmeasured/junk phases stay null -- never fabricated 0
  // (a measured 0 with layoutRan=false is an idle frame, kept distinct).
  function phasePick(key) {
    var sources = [lastFrame, t, lastFrame && lastFrame.timing && typeof lastFrame.timing === 'object' ? lastFrame.timing : null];
    for (var i = 0; i < sources.length; i += 1) {
      if (sources[i] && typeof sources[i] === 'object') {
        var v = finiteNonNeg(sources[i][key]);
        if (v !== null) return v;
      }
    }
    return null;
  }
  function boolPick(key) {
    var sources = [lastFrame, lastFrame && lastFrame.timing && typeof lastFrame.timing === 'object' ? lastFrame.timing : null];
    for (var i = 0; i < sources.length; i += 1) {
      if (sources[i] && typeof sources[i][key] === 'boolean') return sources[i][key];
    }
    return null;
  }
  var glUploadMs = phasePick('glUploadMs');
  if (glUploadMs === null) glUploadMs = phasePick('uploadMs');
  var uploadMs = phasePick('uploadMs');
  if (uploadMs === null) uploadMs = glUploadMs;

  return {
    timing: {
      bootPrewarmMs: bootPrewarmMs,
      mountMs: mountMs,
      firstFrameMs: firstFrameMs,
      mountWallMs: mountWallMs,
      frameMs: phasePick('frameMs'),
      layoutMs: phasePick('layoutMs'),
      layoutRan: boolPick('layoutRan'),
      planMs: phasePick('planMs'),
      buildMs: phasePick('buildMs'),
      glUploadMs: glUploadMs,
      uploadMs: uploadMs,
      drawMs: phasePick('drawMs'),
      backdropMs: phasePick('backdropMs'),
    },
    hasAuditTiming: Boolean(t),
    auditReady: auditReady,
  };
}

export function readPerfProbeSnapshotInPage() {
  var p = window.__airPerf || {};
  var rawFrames = Array.isArray(p.frames) ? p.frames : [];
  var frames = [];
  for (var f = 0; f < rawFrames.length; f += 1) {
    var fv = rawFrames[f];
    if (typeof fv === 'number' && isFinite(fv) && fv >= 0) frames.push(fv);
  }
  var events = Array.isArray(p.events) ? p.events : [];
  var eventDurations = [];
  for (var i = 0; i < events.length; i += 1) {
    var d = events[i] && events[i].duration;
    if (typeof d === 'number' && isFinite(d) && d >= 0) eventDurations.push(d);
  }
  var longTasks = Array.isArray(p.longTasks) ? p.longTasks : [];
  var longTaskDurations = [];
  for (var j = 0; j < longTasks.length; j += 1) {
    var ld = longTasks[j] && longTasks[j].duration;
    if (typeof ld === 'number' && isFinite(ld) && ld >= 0) longTaskDurations.push(ld);
  }
  return {
    frames: frames,
    eventDurations: eventDurations,
    longTasks: longTaskDurations,
    observerReady: p.observerReady === true,
    rafTicks: typeof p.rafTicks === 'number' ? p.rafTicks : null,
  };
}

export function beginPerfSamplesInPage() {
  if (window.__airPerf && typeof window.__airPerf.beginSamples === 'function') {
    window.__airPerf.beginSamples();
    return true;
  }
  return false;
}

export function endPerfSamplesInPage() {
  if (window.__airPerf && typeof window.__airPerf.endSamples === 'function') {
    window.__airPerf.endSamples();
  }
  return true;
}

export function prepareClickTargetInPage(selector) {
  var el = null;
  try { el = document.querySelector(selector); } catch (e) { el = null; }
  if (!el) return { found: false, selector: selector };
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* ignore */ }
  var rect = el.getBoundingClientRect();
  var p = window.__airPerf;
  var prevSeq = p && typeof p.inputSeq === 'number' ? p.inputSeq : 0;
  return {
    found: rect.width > 0 && rect.height > 0,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    prevSeq: prevSeq,
    selector: selector,
  };
}

export function readClickToPaintSampleInPage(prevSeq) {
  var p = window.__airPerf || {};
  var inputs = Array.isArray(p.inputs) ? p.inputs : [];
  var chosen = null;
  for (var i = 0; i < inputs.length; i += 1) {
    if (inputs[i].seq > prevSeq) { chosen = inputs[i]; break; }
  }
  if (!chosen && p.lastInputAt !== null && p.lastInputAt !== undefined) {
    chosen = { seq: p.inputSeq || (prevSeq + 1), inputAt: p.lastInputAt };
  }
  if (!chosen) {
    return Promise.resolve({ measured: false, sampleMs: null, reason: 'no-input-event-recorded' });
  }
  var inputAt = chosen.inputAt;
  var seq = chosen.seq;
  var stamps = Array.isArray(p.rafTimestamps) ? p.rafTimestamps.slice() : [];

  function computeFrom(rafList) {
    var firstAfter = null;
    var secondAfter = null;
    for (var j = 0; j < rafList.length; j += 1) {
      var t = rafList[j];
      if (t >= inputAt) {
        if (firstAfter === null) firstAfter = t;
        else if (t > firstAfter) { secondAfter = t; break; }
      }
    }
    if (secondAfter === null) return null;
    return secondAfter - inputAt;
  }

  var existing = computeFrom(stamps);
  if (existing !== null && isFinite(existing) && existing >= 0) {
    return Promise.resolve({ measured: true, sampleMs: existing, inputAt: inputAt, paintAt: inputAt + existing, seq: seq });
  }

  return new Promise(function (resolve) {
    var framesLeft = 8;
    function step() {
      framesLeft -= 1;
      var list = (window.__airPerf && window.__airPerf.rafTimestamps) ? window.__airPerf.rafTimestamps : [];
      var val = computeFrom(list);
      if (val !== null && isFinite(val) && val >= 0) {
        resolve({ measured: true, sampleMs: val, inputAt: inputAt, paintAt: inputAt + val, seq: seq });
        return;
      }
      if (framesLeft <= 0) {
        resolve({ measured: false, sampleMs: null, inputAt: inputAt, reason: 'paint-rAF-not-observed-within-timeout' });
        return;
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
      else setTimeout(step, 16);
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
    else setTimeout(step, 16);
  });
}

export function measureClickToPaintInPage(selector, rounds) {
  function readSample(prevSeq) {
    var p = window.__airPerf || {};
    var inputs = Array.isArray(p.inputs) ? p.inputs : [];
    var chosen = null;
    for (var i = 0; i < inputs.length; i += 1) {
      if (inputs[i].seq > prevSeq) { chosen = inputs[i]; break; }
    }
    if (!chosen && p.lastInputAt !== null && p.lastInputAt !== undefined) {
      chosen = { seq: p.inputSeq || (prevSeq + 1), inputAt: p.lastInputAt };
    }
    if (!chosen) return Promise.resolve({ measured: false, sampleMs: null });
    var inputAt = chosen.inputAt;
    function computeFrom(rafList) {
      var firstAfter = null;
      var secondAfter = null;
      for (var j = 0; j < rafList.length; j += 1) {
        var t = rafList[j];
        if (t >= inputAt) {
          if (firstAfter === null) firstAfter = t;
          else if (t > firstAfter) { secondAfter = t; break; }
        }
      }
      if (secondAfter === null) return null;
      return secondAfter - inputAt;
    }
    return new Promise(function (resolve) {
      var left = 8;
      function step() {
        left -= 1;
        var list = (window.__airPerf && window.__airPerf.rafTimestamps) ? window.__airPerf.rafTimestamps : [];
        var val = computeFrom(list);
        if (val !== null && isFinite(val) && val >= 0) { resolve({ measured: true, sampleMs: val }); return; }
        if (left <= 0) { resolve({ measured: false, sampleMs: null }); return; }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
        else setTimeout(step, 16);
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
      else setTimeout(step, 16);
    });
  }

  var n = typeof rounds === 'number' && isFinite(rounds) && rounds > 0 ? Math.floor(rounds) : 5;
  var samples = [];
  var idx = 0;
  function next() {
    if (idx >= n) return Promise.resolve(samples);
    var el = null;
    try { el = document.querySelector(selector); } catch (e) { el = null; }
    if (!el) return Promise.resolve(samples);
    var before = (window.__airPerf && window.__airPerf.inputSeq) || 0;
    if (typeof el.click === 'function') el.click();
    return readSample(before).then(function (s) {
      if (s && s.measured && typeof s.sampleMs === 'number') samples.push(s.sampleMs);
      idx += 1;
      return next();
    });
  }
  return next();
}

export function readIdleWindowInPage(durationMs) {
  function readAuditCounter(audit, keys, lastFrameKeys) {
    if (!audit || typeof audit !== 'object') return null;
    for (var i = 0; i < keys.length; i += 1) {
      var v = audit[keys[i]];
      if (typeof v === 'number' && isFinite(v)) return v;
    }
    if (lastFrameKeys && audit.lastFrame && typeof audit.lastFrame === 'object') {
      for (var j = 0; j < lastFrameKeys.length; j += 1) {
        var lv = audit.lastFrame[lastFrameKeys[j]];
        if (typeof lv === 'number' && isFinite(lv)) return lv;
      }
    }
    return null;
  }

  var totalMs = typeof durationMs === 'number' && isFinite(durationMs) && durationMs > 0 ? durationMs : 2000;
  var oneSecMs = Math.min(1000, totalMs);
  var auditStart = window.__audit || null;
  var layoutStart = readAuditCounter(auditStart, ['layoutCount', 'layouts', 'layoutCountTotal'], ['layoutCount']);
  var drawStart = readAuditCounter(auditStart, ['drawCalls', 'drawCallsTotal', 'drawCount'], ['drawCalls']);
  var frameCountStart = readAuditCounter(auditStart, ['frameCount', 'frames', 'renderedFrames'], null);
  var p = window.__airPerf || {};
  var longStartIdx = Array.isArray(p.longTasks) ? p.longTasks.length : 0;

  return new Promise(function (resolve) {
    var startNow = performance.now();
    var rafTicksFirstSec = 0;
    var rafTicksTotal = 0;
    var firstSecDone = false;
    var done = false;

    function onRaf() {
      if (done) return;
      var now = performance.now();
      var elapsed = now - startNow;
      rafTicksTotal += 1;
      if (!firstSecDone && elapsed <= oneSecMs) {
        rafTicksFirstSec += 1;
      } else if (!firstSecDone && elapsed > oneSecMs) {
        firstSecDone = true;
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(onRaf);
    }

    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(onRaf);

    setTimeout(function () {
      done = true;
      var endNow = performance.now();
      var auditEnd = window.__audit || null;
      var layoutEnd = readAuditCounter(auditEnd, ['layoutCount', 'layouts', 'layoutCountTotal'], ['layoutCount']);
      var drawEnd = readAuditCounter(auditEnd, ['drawCalls', 'drawCallsTotal', 'drawCount'], ['drawCalls']);
      var frameCountEnd = readAuditCounter(auditEnd, ['frameCount', 'frames', 'renderedFrames'], null);
      var longTasks = (window.__airPerf && Array.isArray(window.__airPerf.longTasks)) ? window.__airPerf.longTasks : [];
      var cpuBusyMs = 0;
      var longTaskCount = 0;
      for (var i = longStartIdx; i < longTasks.length; i += 1) {
        var d = longTasks[i] && longTasks[i].duration;
        if (typeof d === 'number' && isFinite(d)) { cpuBusyMs += d; longTaskCount += 1; }
      }
      var missing = [];
      var layoutDelta = layoutStart !== null && layoutEnd !== null ? layoutEnd - layoutStart : null;
      var drawDelta = drawStart !== null && drawEnd !== null ? drawEnd - drawStart : null;
      var frameDelta = frameCountStart !== null && frameCountEnd !== null ? frameCountEnd - frameCountStart : null;
      if (layoutDelta === null) missing.push('window.__audit.layoutCount');
      if (drawDelta === null) missing.push('window.__audit.drawCalls');
      if (frameDelta === null) missing.push('window.__audit.frameCount');

      resolve({
        windowMs: endNow - startNow,
        rafCallbacksIn1s: rafTicksFirstSec,
        rafTicksInWindow: rafTicksTotal,
        layoutCountDelta: layoutDelta,
        drawCallsDelta: drawDelta,
        frameCountDelta: frameDelta,
        cpuBusyMsIn2s: cpuBusyMs,
        cpuBusyBasis: 'longtask-duration-sum',
        longTaskCount: longTaskCount,
        missingCounters: missing,
      });
    }, totalMs);
  });
}
