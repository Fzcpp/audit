export const SAFETY_PROBE_VERSION = 'safety-probe/1';

export const DEFAULT_MAX_STACK_LEN = 1200;
export const DEFAULT_MAX_RECORDS = 200;
export const DEFAULT_TEXT_SNIPPET_LEN = 300;

export const NAMED_CHECK_NAMES = Object.freeze([
  'hasCanvasOrVisibleBody',
  'bodyNonEmpty',
  'visibleCanvas',
  'selectorVisible',
]);

function truncateText(value, maxLen) {
  const s = String(value == null ? '' : value);
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 400;
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

function isFaviconMessage(text, locationUrl) {
  const url = String(locationUrl || '');
  if (/favicon(?:\.ico|\.svg|\.png)?/i.test(url)) return true;
  const msg = String(text || '');
  return /\/favicon(?:\.ico|\.svg|\.png)?(?:\b|$)/i.test(msg);
}

function normalizeErrorRecord(entry, fallbackSource, maxLen) {
  if (entry == null) return { message: 'null', stack: '', url: '', line: null, col: null, source: fallbackSource };
  if (typeof entry === 'string') {
    return { message: truncateText(entry, 400), stack: truncateText(entry, maxLen), url: '', line: null, col: null, source: fallbackSource };
  }
  if (entry instanceof Error || (typeof entry === 'object' && entry.stack && !entry.message)) {
    const stack = String(entry.stack || '');
    const firstLine = stack.split('\n')[0] || '';
    return { message: truncateText(entry.message || firstLine, 400), stack: truncateText(stack, maxLen), url: '', line: null, col: null, source: fallbackSource };
  }
  if (typeof entry === 'object') {
    const message = entry.message != null
      ? String(entry.message)
      : entry.error && entry.error.message != null
        ? String(entry.error.message)
        : entry.reason != null
          ? String(entry.reason)
          : String(entry.text || '');
    const stack = entry.stack != null
      ? String(entry.stack)
      : entry.error && entry.error.stack != null
        ? String(entry.error.stack)
        : entry.reason && entry.reason.stack != null
          ? String(entry.reason.stack)
          : message;
    return {
      message: truncateText(message || stack || '(empty)', 400),
      stack: truncateText(stack || message, maxLen),
      url: String(entry.url || entry.filename || (entry.location && entry.location.url) || ''),
      line: Number.isFinite(entry.line) ? entry.line : (Number.isFinite(entry.lineno) ? entry.lineno : null),
      col: Number.isFinite(entry.col) ? entry.col : (Number.isFinite(entry.colno) ? entry.colno : null),
      source: entry.source ? String(entry.source) : fallbackSource,
    };
  }
  const text = String(entry);
  return { message: truncateText(text, 400), stack: truncateText(text, maxLen), url: '', line: null, col: null, source: fallbackSource };
}

function isNamedCheckName(name) {
  return NAMED_CHECK_NAMES.includes(name);
}

export function runNamedCheckInPage(nameOrPayload, stepOrArgs) {
  let name = nameOrPayload;
  let args = stepOrArgs && typeof stepOrArgs === 'object' ? stepOrArgs : {};
  if (nameOrPayload && typeof nameOrPayload === 'object' && !Array.isArray(nameOrPayload)) {
    name = nameOrPayload.name || nameOrPayload.check || '';
    args = (nameOrPayload.args && typeof nameOrPayload.args === 'object')
      ? nameOrPayload.args
      : (stepOrArgs && typeof stepOrArgs === 'object' ? stepOrArgs : nameOrPayload);
  }
  const isElementVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden], [inert]')) return false;
    try {
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    } catch (_err) {
      return false;
    }
  };
  const hasSizedCanvas = () => {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    for (let i = 0; i < canvases.length; i += 1) {
      const c = canvases[i];
      const rect = c.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0 && c.width > 0 && c.height > 0) return true;
    }
    return false;
  };
  const bodyInfo = () => {
    const body = document.body;
    if (!body) return { exists: false, textLength: 0, textSnippet: '' };
    const text = String(body.innerText || '').trim();
    return { exists: true, textLength: text.length, textSnippet: text.slice(0, 160) };
  };
  const hasDocumentContent = () => {
    if (!document.body) return false;
    const info = bodyInfo();
    return info.textLength > 0 || hasSizedCanvas();
  };

  if (name === 'hasCanvasOrVisibleBody') {
    const ok = hasDocumentContent();
    return { name, ok, detail: { ...bodyInfo(), hasSizedCanvas: hasSizedCanvas() }, message: ok ? '' : '页面既无可见文本也无尺寸非零 canvas' };
  }
  if (name === 'bodyNonEmpty') {
    const info = bodyInfo();
    const ok = info.exists && info.textLength > 0;
    return { name, ok, detail: info, message: ok ? '' : 'document.body 缺失或 innerText 为空' };
  }
  if (name === 'visibleCanvas') {
    const ok = hasSizedCanvas();
    return { name, ok, detail: { hasSizedCanvas: ok, canvasCount: document.querySelectorAll('canvas').length }, message: ok ? '' : '未找到尺寸非零 canvas' };
  }
  if (name === 'selectorVisible') {
    const selector = typeof args.selector === 'string' ? args.selector : '';
    if (!selector) return { name, ok: false, detail: { selector }, message: 'selectorVisible 需要非空 selector' };
    let el = null;
    try { el = document.querySelector(selector); } catch (err) { return { name, ok: false, detail: { selector, error: String(err && err.message ? err.message : err) }, message: '选择器语法无效: ' + selector }; }
    const ok = isElementVisible(el);
    return { name, ok, detail: { selector, found: Boolean(el), visible: ok }, message: ok ? '' : '目标元素不可见: ' + selector };
  }
  return { name: String(name || ''), ok: false, detail: {}, message: '未知名检查函数: ' + String(name || '') };
}

export function healthSnapshotInPage() {
  const body = document.body;
  const text = body ? String(body.innerText || '').trim() : '';
  const canvases = document.querySelectorAll('canvas');
  let hasSizedCanvas = false;
  for (let i = 0; i < canvases.length; i += 1) {
    const c = canvases[i];
    const rect = c.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0 && c.width > 0 && c.height > 0) {
      hasSizedCanvas = true;
      break;
    }
  }
  return {
    bodyExists: Boolean(body),
    textLength: text.length,
    textSnippet: text.slice(0, 160),
    hasSizedCanvas,
    canvasCount: canvases.length,
    title: document.title || '',
    url: typeof location !== 'undefined' ? location.href : '',
    readyState: document.readyState || '',
  };
}

export function drainSafetyProbeInPage() {
  const probe = typeof window !== 'undefined' ? window.__safetyProbe : null;
  if (probe && typeof probe.drain === 'function') return probe.drain();
  return {
    version: null,
    installed: false,
    windowErrorEvents: [],
    windowErrorEventCount: 0,
    windowErrorEventTruncatedCount: 0,
    unhandledRejections: [],
    unhandledRejectionCount: 0,
    unhandledRejectionTruncatedCount: 0,
    consoleErrors: [],
    consoleErrorCount: 0,
    consoleErrorTruncatedCount: 0,
    consolePatched: false,
    marks: [],
  };
}

export function expectTextInPage(args) {
  const a = args && typeof args === 'object' ? args : {};
  let text = '';
  if (a.selector) {
    const el = document.querySelector(a.selector);
    text = el ? String(el.innerText || el.textContent || '') : '';
  } else {
    text = document.body ? String(document.body.innerText || document.body.textContent || '') : '';
  }
  return text.includes(String(a.text || ''));
}

export function boxheadInGameReadyInPage() {
  const root = document.documentElement;
  const hud = document.querySelector('#hud');
  if (!root || !hud) return false;
  return root.classList.contains('in-game')
    && !root.classList.contains('loading')
    && window.getComputedStyle(hud).display !== 'none';
}

export function checkPageHealthSnapshot(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const bodyExists = Boolean(snap.bodyExists);
  const textLength = Number.isFinite(snap.textLength) ? snap.textLength : 0;
  const hasSizedCanvas = Boolean(snap.hasSizedCanvas);
  const ok = bodyExists && (textLength > 0 || hasSizedCanvas);
  return {
    ok,
    bodyExists,
    textLength,
    hasSizedCanvas,
    reason: ok ? null : (!bodyExists ? 'document.body 不存在（疑似白屏/未渲染）' : 'body innerText 为空且无尺寸非零 canvas（疑似白屏）'),
  };
}

export function installSafetyProbe(options) {
  if (typeof window === 'undefined') return { installed: false, reason: 'no-window' };
  if (window.__safetyProbe && typeof window.__safetyProbe.drain === 'function') {
    return {
      installed: true,
      alreadyInstalled: true,
      version: window.__safetyProbe.version || 'safety-probe/1',
      consolePatched: Boolean(window.__safetyProbe.consolePatched),
    };
  }

  const cfg = options && typeof options === 'object' ? options : {};
  const maxStackLen = Math.max(200, Number(cfg.maxStackLen) || 1200);
  const maxRecords = Math.max(10, Number(cfg.maxRecords) || 200);
  const maxSnippetLen = Math.max(64, Number(cfg.maxTextLen) || 300);

  const state = {
    version: String(cfg.version || 'safety-probe/1'),
    startedAtMs: Date.now(),
    startedPerfMs: typeof performance !== 'undefined' && performance.now ? performance.now() : 0,
    windowErrorEvents: [],
    unhandledRejections: [],
    consoleErrors: [],
    consoleErrorCount: 0,
    consoleErrorTruncatedCount: 0,
    windowErrorEventCount: 0,
    unhandledRejectionCount: 0,
    windowErrorEventTruncatedCount: 0,
    unhandledRejectionTruncatedCount: 0,
    marks: [],
    pushErrorTruncated: 0,
  };

  function slice(value, maxLen) {
    const s = String(value == null ? '' : value);
    const limit = maxLen || maxStackLen;
    return s.length > limit ? s.slice(0, limit) + '…' : s;
  }

  function reasonText(reason) {
    try {
      if (reason == null) return 'null';
      if (typeof reason === 'string') return reason;
      if (reason.message != null) return String(reason.message);
      if (typeof reason === 'object') {
        try { return JSON.stringify(reason); } catch (_e) { return String(reason); }
      }
      return String(reason);
    } catch (_e) {
      return '(unreadable reason)';
    }
  }

  function reasonStack(reason) {
    try {
      if (reason && typeof reason.stack === 'string' && reason.stack) return reason.stack;
      return reasonText(reason);
    } catch (_e) {
      return '(unreadable stack)';
    }
  }

  function isFavicon(text, url) {
    if (/favicon(?:\.ico|\.svg|\.png)?/i.test(String(url || ''))) return true;
    return /\/favicon(?:\.ico|\.svg|\.png)?(?:\b|$)/i.test(String(text || ''));
  }

  function onWindowError(event) {
    state.windowErrorEventCount += 1;
    const record = {
      type: 'window.error',
      message: slice(event && event.message ? event.message : (event && event.error && event.error.message) || '(unknown error)', maxSnippetLen),
      stack: slice(event && event.error && event.error.stack ? event.error.stack : (event && event.message ? event.message : ''), maxStackLen),
      url: slice(event && event.filename ? event.filename : '', maxSnippetLen),
      line: event && Number.isFinite(event.lineno) ? event.lineno : null,
      col: event && Number.isFinite(event.colno) ? event.colno : null,
      time: Date.now(),
      perfNow: typeof performance !== 'undefined' && performance.now ? Math.round((performance.now() - state.startedPerfMs) * 100) / 100 : null,
    };
    if (state.windowErrorEvents.length < maxRecords) state.windowErrorEvents.push(record);
    else state.windowErrorEventTruncatedCount += 1;
  }

  function onUnhandledRejection(event) {
    state.unhandledRejectionCount += 1;
    const reason = event ? event.reason : undefined;
    const text = reasonText(reason);
    const record = {
      type: 'unhandledrejection',
      message: slice(text, maxSnippetLen),
      stack: slice(reasonStack(reason), maxStackLen),
      url: typeof location !== 'undefined' ? location.href : '',
      line: null,
      col: null,
      time: Date.now(),
      perfNow: typeof performance !== 'undefined' && performance.now ? Math.round((performance.now() - state.startedPerfMs) * 100) / 100 : null,
    };
    if (state.unhandledRejections.length < maxRecords) state.unhandledRejections.push(record);
    else state.unhandledRejectionTruncatedCount += 1;
  }

  window.addEventListener('error', onWindowError, false);
  window.addEventListener('unhandledrejection', onUnhandledRejection, false);

  const originalConsoleError = console.error;
  console.error = function safetyWrappedConsoleError() {
    try {
      const args = Array.prototype.slice.call(arguments);
      const parts = [];
      for (let i = 0; i < args.length && i < 8; i += 1) {
        const item = args[i];
        if (item && typeof item.stack === 'string' && item.stack) parts.push(String(item.stack));
        else if (typeof item === 'string') parts.push(item);
        else {
          try { parts.push(JSON.stringify(item)); } catch (_e) { parts.push(String(item)); }
        }
      }
      const joined = parts.join(' ');
      let locUrl = '';
      try { locUrl = typeof location !== 'undefined' ? location.href : ''; } catch (_e) { locUrl = ''; }
      const record = {
        type: 'console.error',
        message: slice(joined || '(empty console.error)', maxSnippetLen),
        url: slice(locUrl, maxSnippetLen),
        favicon: isFavicon(joined, locUrl),
        time: Date.now(),
      };
      state.consoleErrorCount += 1;
      if (state.consoleErrors.length < maxRecords) state.consoleErrors.push(record);
      else state.consoleErrorTruncatedCount += 1;
    } catch (_wrapErr) {
      state.pushErrorTruncated += 1;
    }
    return originalConsoleError.apply(console, arguments);
  };
  state.consolePatched = console.error !== originalConsoleError;

  state.mark = function mark(label, extra) {
    const entry = {
      label: String(label == null ? '' : label).slice(0, 160),
      time: Date.now(),
      perfNow: typeof performance !== 'undefined' && performance.now ? Math.round((performance.now() - state.startedPerfMs) * 100) / 100 : null,
    };
    if (extra !== undefined) entry.extra = extra;
    state.marks.push(entry);
    if (state.marks.length > 1000) state.marks.shift();
    return entry;
  };

  state.drain = function drain() {
    return {
      version: state.version,
      startedAtMs: state.startedAtMs,
      windowErrorEvents: state.windowErrorEvents.slice(),
      windowErrorEventCount: state.windowErrorEventCount,
      windowErrorEventTruncatedCount: state.windowErrorEventTruncatedCount,
      unhandledRejections: state.unhandledRejections.slice(),
      unhandledRejectionCount: state.unhandledRejectionCount,
      unhandledRejectionTruncatedCount: state.unhandledRejectionTruncatedCount,
      consoleErrors: state.consoleErrors.slice(),
      consoleErrorCount: state.consoleErrorCount,
      consoleErrorTruncatedCount: state.consoleErrorTruncatedCount,
      marks: state.marks.slice(),
      consolePatched: Boolean(state.consolePatched),
    };
  };

  state.pageCheck = function pageCheck(name, args) {
    const isElementVisible = function isElementVisible(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden) return false;
      if (typeof el.closest === 'function' && el.closest('[hidden], [inert]')) return false;
      try {
        const style = window.getComputedStyle(el);
        if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return Boolean(rect && rect.width > 0 && rect.height > 0);
      } catch (_err) {
        return false;
      }
    };
    const hasSizedCanvas = function hasSizedCanvas() {
      const canvases = document.querySelectorAll('canvas');
      for (let i = 0; i < canvases.length; i += 1) {
        const c = canvases[i];
        const rect = c.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0 && c.width > 0 && c.height > 0) return true;
      }
      return false;
    };
    const bodyInfo = function bodyInfo() {
      const body = document.body;
      if (!body) return { exists: false, textLength: 0, textSnippet: '' };
      const text = String(body.innerText || '').trim();
      return { exists: true, textLength: text.length, textSnippet: slice(text, 160) };
    };

    if (name === 'hasCanvasOrVisibleBody') {
      const info = bodyInfo();
      const canvasOk = hasSizedCanvas();
      const ok = info.exists && (info.textLength > 0 || canvasOk);
      return { name, ok, detail: { exists: info.exists, textLength: info.textLength, textSnippet: info.textSnippet, hasSizedCanvas: canvasOk }, message: ok ? '' : '页面既无可见文本也无尺寸非零 canvas' };
    }
    if (name === 'bodyNonEmpty') {
      const info = bodyInfo();
      const ok = info.exists && info.textLength > 0;
      return { name, ok, detail: { exists: info.exists, textLength: info.textLength, textSnippet: info.textSnippet }, message: ok ? '' : 'document.body 缺失或 innerText 为空' };
    }
    if (name === 'visibleCanvas') {
      const canvasOk = hasSizedCanvas();
      return { name, ok: canvasOk, detail: { hasSizedCanvas: canvasOk, canvasCount: document.querySelectorAll('canvas').length }, message: canvasOk ? '' : '未找到尺寸非零 canvas' };
    }
    if (name === 'selectorVisible') {
      const selector = args && typeof args.selector === 'string' ? args.selector : '';
      if (!selector) return { name, ok: false, detail: { selector }, message: 'selectorVisible 需要非空 selector' };
      let el = null;
      try { el = document.querySelector(selector); } catch (err) { return { name, ok: false, detail: { selector, error: String(err && err.message ? err.message : err) }, message: '选择器语法无效: ' + selector }; }
      const ok = isElementVisible(el);
      return { name, ok, detail: { selector, found: Boolean(el), visible: ok }, message: ok ? '' : '目标元素不可见: ' + selector };
    }
    return { name: String(name || ''), ok: false, detail: {}, message: '未知名检查函数: ' + String(name || '') };
  };

  state.healthCheck = function healthCheck() {
    const body = document.body;
    const text = body ? String(body.innerText || '').trim() : '';
    const canvases = document.querySelectorAll('canvas');
    let canvasOk = false;
    for (let i = 0; i < canvases.length; i += 1) {
      const c = canvases[i];
      const rect = c.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0 && c.width > 0 && c.height > 0) {
        canvasOk = true;
        break;
      }
    }
    return {
      bodyExists: Boolean(body),
      textLength: text.length,
      textSnippet: slice(text, 160),
      hasSizedCanvas: canvasOk,
      canvasCount: canvases.length,
      title: document.title || '',
      url: typeof location !== 'undefined' ? location.href : '',
    };
  };

  window.__safetyProbe = state;
  return {
    installed: true,
    version: state.version,
    consolePatched: state.consolePatched,
  };
}

function normalizeConsoleMessageText(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function isNetworkResourceConsoleMessage(text) {
  return /^\s*Failed to load resource:/i.test(text);
}

export function mergeConsoleErrorSources(hookErrors, playwrightErrors) {
  const hookList = Array.isArray(hookErrors) ? hookErrors : [];
  const pwList = Array.isArray(playwrightErrors) ? playwrightErrors : [];

  const merged = hookList.map((item) => {
    const message = typeof item === 'string' ? item : String(item && item.message ? item.message : '');
    const url = typeof item === 'object' && item && item.url ? String(item.url) : '';
    const favicon = (typeof item === 'object' && item ? Boolean(item.favicon) : false)
      || isFaviconConsoleError({ message, url })
      || isFaviconMessage(message, url);
    return {
      message: truncateText(message, 600),
      stack: truncateText(message, 600),
      url,
      favicon,
      source: 'page.console.error-hook',
    };
  });

  const consumed = new Array(merged.length).fill(false);
  const mergedNormKeys = merged.map((r) => normalizeConsoleMessageText(r.message));

  for (const raw of pwList) {
    const msg = typeof raw === 'string' ? raw : String(raw && raw.message != null ? raw.message : '');
    const url = typeof raw === 'object' && raw && raw.url ? String(raw.url) : '';
    const locUrl = typeof raw === 'object' && raw && raw.locationUrl ? String(raw.locationUrl) : '';
    const effUrl = url || locUrl;
    const favicon = Boolean(typeof raw === 'object' && raw && raw.favicon)
      || isFaviconConsoleError({ message: msg, url: effUrl })
      || isFaviconMessage(msg, effUrl);

    const normPw = normalizeConsoleMessageText(msg);
    let matchedIdx = -1;
    if (!isNetworkResourceConsoleMessage(msg)) {
      for (let i = 0; i < merged.length; i += 1) {
        if (consumed[i]) continue;
        const hk = mergedNormKeys[i];
        if (!hk || !normPw) continue;
        if (hk === normPw) {
          matchedIdx = i;
          break;
        }
        const shorter = hk.length <= normPw.length ? hk : normPw;
        const longer = hk.length > normPw.length ? hk : normPw;
        if (shorter.length >= 24 && longer.includes(shorter)) {
          matchedIdx = i;
          break;
        }
      }
    }
    if (matchedIdx >= 0) {
      consumed[matchedIdx] = true;
      continue;
    }

    merged.push({
      message: truncateText(msg, 600),
      stack: truncateText(msg, 600),
      url: effUrl,
      favicon,
      source: 'playwright.console',
    });
  }

  return merged;
}

export function isFaviconConsoleError(entry) {
  if (!entry) return false;
  if (typeof entry === 'object' && entry.favicon === true) return true;
  const text = typeof entry === 'string' ? entry : String(entry.message || entry.text || '');
  const url = typeof entry === 'object' && entry.url ? String(entry.url) : (typeof entry === 'object' && entry.locationUrl ? String(entry.locationUrl) : '');
  return isFaviconMessage(text, url);
}

function toArrayOrCount(value, explicitCount) {
  if (Array.isArray(value)) {
    const count = Number.isFinite(explicitCount) && explicitCount >= 0
      ? Math.max(value.length, Math.floor(explicitCount))
      : value.length;
    return { list: value, count };
  }
  if (Number.isFinite(value) && value >= 0) {
    const n = Math.floor(value);
    return { list: [], count: n, countOnly: true };
  }
  const count = Number.isFinite(explicitCount) && explicitCount >= 0 ? Math.floor(explicitCount) : 0;
  return { list: [], count };
}

export function summarizeSafetyResult(rawCapture) {
  const raw = rawCapture && typeof rawCapture === 'object' ? rawCapture : {};
  const maxStackLen = Number.isFinite(raw.maxStackLen) && raw.maxStackLen > 0 ? raw.maxStackLen : DEFAULT_MAX_STACK_LEN;
  const maxSamples = Number.isFinite(raw.maxSamples) && raw.maxSamples > 0 ? raw.maxSamples : DEFAULT_MAX_RECORDS;

  const windowErrors = toArrayOrCount(raw.windowErrorEvents, raw.windowErrorEventCount);
  const unhandledRej = toArrayOrCount(raw.unhandledRejections, raw.unhandledRejectionCount);
  const pageErr = toArrayOrCount(raw.pageErrors, raw.pageErrorCount);
  const crashInfo = toArrayOrCount(raw.crashes, raw.crashCount);
  const consoleErr = toArrayOrCount(raw.consoleErrors, raw.consoleErrorCount);

  const windowErrorEventCount = windowErrors.count;
  const unhandledRejectionCount = unhandledRej.count;
  const pageErrorCount = pageErr.count;
  const crashCount = crashInfo.count;
  const consoleErrorCount = consoleErr.count;

  const pageErrors = pageErr.list.slice(0, maxSamples).map((e) => normalizeErrorRecord(e, 'playwright.pageerror', maxStackLen));
  const crashes = crashInfo.list.length
    ? crashInfo.list.slice(0, maxSamples).map((c, i) => (typeof c === 'string' ? { reason: c, index: i } : { reason: String((c && (c.reason || c.message)) || 'page crashed'), index: i }))
    : Array.from({ length: Math.min(crashCount, maxSamples) }, (_, i) => ({ reason: 'page crashed', index: i }));
  const windowErrorEvents = windowErrors.list.slice(0, maxSamples).map((e) => normalizeErrorRecord(e, 'window.error', maxStackLen));
  const unhandledRejections = unhandledRej.list.slice(0, maxSamples).map((e) => normalizeErrorRecord(e, 'unhandledrejection', maxStackLen));
  const consoleErrors = consoleErr.list.slice(0, maxSamples).map((e) => {
    const rec = normalizeErrorRecord(e, 'console.error', Math.min(maxStackLen, 800));
    rec.favicon = isFaviconConsoleError(e) || isFaviconMessage(rec.message, rec.url);
    return rec;
  });

  const faviconCountFromFullList = consoleErr.list.filter((e) => isFaviconConsoleError(e)).length;
  const faviconConsoleErrors = Number.isFinite(raw.faviconConsoleErrors) && raw.faviconConsoleErrors >= 0
    ? Math.floor(raw.faviconConsoleErrors)
    : faviconCountFromFullList;
  const nonFaviconConsoleErrors = Number.isFinite(raw.nonFaviconConsoleErrors) && raw.nonFaviconConsoleErrors >= 0
    ? Math.floor(raw.nonFaviconConsoleErrors)
    : Math.max(0, consoleErrorCount - faviconConsoleErrors);

  const expectedSteps = Number.isFinite(raw.expectedSteps)
    ? Math.max(0, Math.floor(raw.expectedSteps))
    : (Array.isArray(raw.steps) ? raw.steps.length : 0);
  const stepsInput = Array.isArray(raw.steps) ? raw.steps : [];
  const stepsCompleted = Number.isFinite(raw.stepsCompleted)
    ? Math.max(0, Math.floor(raw.stepsCompleted))
    : stepsInput.filter((s) => s && s.ok === true).length;
  const stepsSucceeded = stepsInput.filter((s) => s && s.ok === true).length;
  const stepsFailed = stepsInput.filter((s) => s && s.ok === false).length;
  const trajectoryCompleted = raw.trajectoryCompleted !== undefined
    ? Boolean(raw.trajectoryCompleted)
    : (expectedSteps > 0 && stepsCompleted === expectedSteps && stepsFailed === 0 && stepsInput.length === expectedSteps);

  const blankScreenEvents = Array.isArray(raw.blankScreenEvents) ? raw.blankScreenEvents : [];
  const failedStep = stepsInput.find((s) => s && s.ok === false) || null;

  const reasons = [];
  if (pageErrorCount > 0) reasons.push(`pageErrors=${pageErrorCount}`);
  if (crashCount > 0) reasons.push(`crashes=${crashCount}`);
  if (blankScreenEvents.length > 0) reasons.push(`blankScreenEvents=${blankScreenEvents.length}`);
  if (!trajectoryCompleted) {
    reasons.push(`轨迹未完成（stepsCompleted=${stepsCompleted}/${expectedSteps}，失败 ${stepsFailed} 步）`);
  }

  const crossChannelNotices = [];
  if (windowErrorEventCount > pageErrorCount) {
    crossChannelNotices.push(`window 'error' 事件数(${windowErrorEventCount})多于 Playwright pageErrors(${pageErrorCount})，可能含资源加载失败或已被页面处理的错误`);
  }
  if (unhandledRejectionCount > 0) {
    crossChannelNotices.push(`页面捕获 unhandledrejection ${unhandledRejectionCount} 次（交叉观察项，不计入 pageErrors 硬门；Playwright pageErrors 通常同步捕获）`);
  }
  if (nonFaviconConsoleErrors > 0) {
    crossChannelNotices.push(`非 favicon 类 console.error ${nonFaviconConsoleErrors} 条（如实单列，不计入 pageErrors 硬门）`);
  }

  const pass = reasons.length === 0;
  const durationMs = Number.isFinite(raw.durationMs)
    ? raw.durationMs
    : (Number.isFinite(raw.startedAtMs) && Number.isFinite(raw.finishedAtMs) ? Math.max(0, raw.finishedAtMs - raw.startedAtMs) : null);

  return {
    id: raw.id || raw.gameId || null,
    gameId: raw.gameId || raw.id || null,
    title: raw.title || null,
    pass,
    status: pass ? 'pass' : 'fail',
    reasons,
    crossChannelNotices,
    counts: {
      pageErrors: pageErrorCount,
      crashes: crashCount,
      windowErrorEvents: windowErrorEventCount,
      unhandledRejections: unhandledRejectionCount,
      consoleErrors: consoleErrorCount,
      faviconConsoleErrors,
      nonFaviconConsoleErrors,
      blankScreenEvents: blankScreenEvents.length,
      expectedSteps,
      stepsCompleted,
      stepsSucceeded,
      stepsFailed,
    },
    pageErrors,
    crashes,
    windowErrorEvents,
    unhandledRejections,
    consoleErrors,
    blankScreenEvents: blankScreenEvents.slice(0, 20),
    failedStepIndex: failedStep ? (Number.isFinite(failedStep.index) ? failedStep.index : stepsInput.indexOf(failedStep)) : null,
    failedStepAction: failedStep ? failedStep.action || null : null,
    steps: stepsInput.map((s, idx) => ({
      index: s && Number.isFinite(s.index) ? s.index : idx,
      name: (s && s.name) || `step-${idx}`,
      action: (s && s.action) || null,
      ok: Boolean(s && s.ok),
      durationMs: s && Number.isFinite(s.durationMs) ? s.durationMs : null,
      error: s && s.error ? truncateText(s.error, 500) : null,
      detail: s && s.detail !== undefined ? s.detail : undefined,
      health: s && s.health ? s.health : undefined,
    })),
    durationMs,
    trajectoryCompleted,
  };
}

const SUITE_COUNT_FIELDS = Object.freeze([
  'pageErrors',
  'crashes',
  'windowErrorEvents',
  'unhandledRejections',
  'consoleErrors',
  'faviconConsoleErrors',
  'nonFaviconConsoleErrors',
  'blankScreenEvents',
  'expectedSteps',
  'stepsCompleted',
]);

function readSuiteCount(item, field) {
  const counts = item && typeof item === 'object' ? item.counts : null;
  if (!counts || typeof counts !== 'object') return null;
  const value = counts[field];
  return Number.isFinite(value) ? value : null;
}

function isGenuinelyPassing(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.pass !== true) return false;
  if (item.trajectoryCompleted !== true) return false;
  for (const field of SUITE_COUNT_FIELDS) {
    if (readSuiteCount(item, field) === null) return false;
  }
  if (readSuiteCount(item, 'pageErrors') > 0) return false;
  if (readSuiteCount(item, 'crashes') > 0) return false;
  if (readSuiteCount(item, 'blankScreenEvents') > 0) return false;
  const expectedSteps = readSuiteCount(item, 'expectedSteps');
  const stepsCompleted = readSuiteCount(item, 'stepsCompleted');
  if (!(expectedSteps > 0)) return false;
  if (stepsCompleted < expectedSteps) return false;
  return true;
}

export function summarizeSuiteResults(results, options = {}) {
  const list = Array.isArray(results) ? results : [];
  const expectedGameIds = Array.isArray(options.expectedGameIds) ? options.expectedGameIds : GAME_IDS_FOR_SUMMARY;
  const expectedSet = new Set(expectedGameIds);
  const seen = new Set();
  const duplicateIds = [];
  for (const item of list) {
    const id = item && item.id;
    if (seen.has(id)) duplicateIds.push(id);
    seen.add(id);
  }
  const missingIds = expectedGameIds.filter((id) => !seen.has(id));
  const unexpectedIds = list.map((item) => item && item.id).filter((id) => !expectedSet.has(id));
  const passed = list.filter((item) => isGenuinelyPassing(item)).length;
  const failed = list.length - passed;
  const pass = list.length > 0
    && missingIds.length === 0
    && duplicateIds.length === 0
    && unexpectedIds.length === 0
    && failed === 0;

  const totals = {};
  for (const field of ['pageErrors', 'crashes', 'windowErrorEvents', 'unhandledRejections', 'consoleErrors', 'faviconConsoleErrors']) {
    totals[field] = list.reduce((sum, item) => {
      const value = readSuiteCount(item, field);
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
  }

  return {
    pass,
    exitCode: pass ? 0 : 1,
    totalGames: list.length,
    expectedGames: expectedGameIds.length,
    passedGames: passed,
    failedGames: failed,
    missingIds,
    duplicateIds,
    unexpectedIds,
    totals,
  };
}

const GAME_IDS_FOR_SUMMARY = Object.freeze([
  'boxhead',
  'metro-dash',
  'fruit-ninja',
  'brick-breaker',
  'crossy-road',
  'clash-royale',
  'flippy-knife',
  'sheep-sheep',
  'random-dice',
]);

export { isNamedCheckName };
