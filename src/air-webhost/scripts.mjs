/**
 * Script collection and execution for the virtual document.
 *
 * - Collects <script> elements in document order (pre-order walk from the document
 *   root so scripts directly under the document are included).
 * - Classic scripts execute in document order: inline code synchronously via the
 *   injected evaluator, external scripts through the injected loader (loadBytes,
 *   loadScript, fetchBytes, or an injected fetch; UTF-8 bytes decoded in pure JS,
 *   Response-like results supported with non-ok failures rejected, relative URLs
 *   resolved against the document <base href> / virtual location).
 * - Module scripts (type="module") defer until after every classic script and then
 *   run in document order. Static import/export and dynamic import syntax are not
 *   supported: the script fails with a structured MODULE_IMPORT_EXPORT_UNSUPPORTED
 *   error instead of reaching the evaluator.
 * - After scripts finish, DOMContentLoaded dispatches on the document (window
 *   capture runs before document listeners, window bubble after them), then load
 *   dispatches on the window (and window.onload).
 * - Script load/evaluation errors are reported through the injected reportError
 *   callback (window error event + host error list) and subsequent scripts continue
 *   unless stopOnError is set.
 * - runScripts always returns a Promise. When every script/evaluator/loader is
 *   synchronous, scripts and lifecycle events complete before the call returns and
 *   the promise is already resolved; asynchronous steps continue via promise
 *   continuations in the same order.
 *
 * No eval / new Function / dynamic import here: the evaluator is always injected.
 */
import { VEvent } from '../air-vnode/events.mjs';
import { resolveUrl } from './url.mjs';

function tagLowerOf(node) {
  return typeof node._tagLower === 'string'
    ? node._tagLower
    : String(node.tagName || node.nodeName || '').toLowerCase();
}

function walkDocumentOrder(doc, visit) {
  if (!doc) return;
  if (Array.isArray(doc.childNodes) && doc.childNodes.length > 0) {
    const walk = (node) => {
      if (!node || visit(node) === false) return;
      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      }
    };
    walk(doc);
    return;
  }
  if (doc.documentElement) {
    const walk = (node) => {
      if (!node || visit(node) === false) return;
      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      }
    };
    walk(doc.documentElement);
  }
}

export function collectScriptElements(doc) {
  const out = [];
  if (!doc) return out;
  walkDocumentOrder(doc, (node) => {
    if (node.nodeType === 1 && tagLowerOf(node) === 'script') out.push(node);
    return true;
  });
  return out;
}

function findFirstBaseHref(doc) {
  if (!doc) return null;
  let found = null;
  walkDocumentOrder(doc, (node) => {
    if (found !== null) return false;
    if (node.nodeType === 1 && tagLowerOf(node) === 'base') {
      const href = attrOf(node, 'href');
      if (href !== null && href.trim() !== '') {
        found = href;
        return false;
      }
    }
    return true;
  });
  return found;
}

function resolveDocumentBase(doc, pageHref) {
  const baseHref = findFirstBaseHref(doc);
  if (baseHref === null) return pageHref;
  return resolveUrl(baseHref, pageHref);
}

const JS_MIME_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'text/jscript',
  'text/livescript',
  'application/x-javascript',
  'text/x-javascript',
]);

function normalizeScriptType(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim().toLowerCase();
  const semi = s.indexOf(';');
  return (semi >= 0 ? s.slice(0, semi) : s).trim();
}

function attrOf(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  const value = el.getAttribute(name);
  return value === null || value === undefined ? null : String(value);
}

function classifyScript(el) {
  const type = normalizeScriptType(attrOf(el, 'type'));
  if (type === 'module') return { kind: 'module', reason: null };
  if (JS_MIME_TYPES.has(type)) return { kind: 'classic', reason: null };
  return { kind: 'unsupported', reason: `unsupported script type "${type}"` };
}

function stripCommentsAndStrings(source) {
  const s = String(source == null ? '' : source);
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && s[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote + quote;
      i += 1;
      while (i < n) {
        const c = s[i];
        if (c === '\\') { i += 2; continue; }
        if (c === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '/') {
      const trimmed = out.replace(/\s+$/, '');
      const prevChar = trimmed[trimmed.length - 1] || '';
      const prevWordMatch = /([A-Za-z_$][\w$]*)$/.exec(trimmed);
      const prevWord = prevWordMatch ? prevWordMatch[1] : '';
      const regexAllowed = prevChar === ''
        || '([{,;:=!&|?+-*%^~<>'.includes(prevChar)
        || /^(?:return|typeof|instanceof|in|of|new|delete|void|case|do|else|yield|await|throw)$/.test(prevWord);
      if (regexAllowed) {
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          const c = s[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j += 1; break; }
          else if (c === '\n') break;
          j += 1;
        }
        out += '';
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Detect static import/export declarations and dynamic import syntax in module
 * code (comments, strings, template literals and regex literals are ignored).
 * @param {string} source
 * @returns {null|{construct:'import'|'export', detail:string}}
 */
export function detectModuleImportsExports(source) {
  const code = stripCommentsAndStrings(source);
  const importHit = /(?:^|[^$\w.])(?:import\s*[({*'"`]|import\s+[\w$]|import\s*\.)/.exec(code);
  if (importHit) {
    const isDynamic = /(?:^|[^$\w.])import\s*\(/.test(importHit[0]);
    return { construct: 'import', detail: isDynamic ? 'dynamic import' : 'import declaration' };
  }
  const exportHit = /(?:^|[^$\w.])export(?:\s*\{|\s*\*|\s+[\w$])/.exec(code);
  if (exportHit) return { construct: 'export', detail: 'export declaration' };
  return null;
}

/**
 * Pure JS UTF-8 decoding (string passthrough for string loaders).
 * Supports Uint8Array / Buffer / ArrayBuffer / ArrayBuffer views / byte arrays.
 * Returns null for unsupported inputs. Invalid byte sequences become U+FFFD.
 */
export function decodeUtf8Bytes(input) {
  if (typeof input === 'string') return input;
  let bytes = null;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (
    input && typeof input === 'object'
    && input.buffer instanceof ArrayBuffer
    && typeof input.byteOffset === 'number'
    && typeof input.byteLength === 'number'
  ) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (Array.isArray(input)) {
    bytes = Uint8Array.from(input, (v) => Number(v) & 0xff);
  } else {
    return null;
  }
  const len = bytes.length;
  let i = 0;
  if (len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  let out = '';
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 < len && (bytes[i + 1] & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
        i += 2;
        continue;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 < len && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
        if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
          out += String.fromCharCode(cp);
          i += 3;
          continue;
        }
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (
        i + 3 < len
        && (bytes[i + 1] & 0xc0) === 0x80
        && (bytes[i + 2] & 0xc0) === 0x80
        && (bytes[i + 3] & 0xc0) === 0x80
      ) {
        const cp = ((b0 & 0x07) << 18)
          | ((bytes[i + 1] & 0x3f) << 12)
          | ((bytes[i + 2] & 0x3f) << 6)
          | (bytes[i + 3] & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          out += String.fromCodePoint(cp);
          i += 4;
          continue;
        }
      }
    }
    out += '\ufffd';
    i += 1;
  }
  return out;
}

function isResponseLike(value) {
  if (!value || typeof value !== 'object') return false;
  return typeof value.arrayBuffer === 'function' || typeof value.text === 'function';
}

function responseLoadError(response, url) {
  const status = response && response.status !== undefined ? response.status : null;
  const detail = status !== null && status !== undefined && status !== ''
    ? `fetch failed (${status}) for ${url}`
    : `fetch failed for ${url}`;
  const err = new Error(detail);
  err.code = 'SCRIPT_LOAD_ERROR';
  err.status = status;
  return err;
}

function isThenable(value) {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/**
 * Create a runScripts(options) function bound to a virtual document/window.
 *
 * @param {object} context
 * @param {object} context.doc VirtualDocument
 * @param {object} context.window virtual window object (passed as evaluator context/this)
 * @param {() => string} context.getHref current virtual location href
 * @param {(event: object) => boolean} context.dispatchWindowEvent
 * @param {(event: object) => boolean} context.dispatchWindowBubbled
 * @param {(event: object) => boolean} [context.dispatchDocumentEvent]
 * @param {(input: object) => object} context.reportError host error reporter (returns error record)
 * @param {Function} [context.defaultEvaluator]
 * @param {Function} [context.defaultLoadBytes]
 */
export function createScriptRunner(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const doc = ctx.doc;
  const win = ctx.window;
  const getHref = typeof ctx.getHref === 'function' ? ctx.getHref : () => 'about:blank';
  const dispatchWindowEvent = typeof ctx.dispatchWindowEvent === 'function' ? ctx.dispatchWindowEvent : () => true;
  const dispatchWindowBubbled = typeof ctx.dispatchWindowBubbled === 'function' ? ctx.dispatchWindowBubbled : () => true;
  const dispatchDocumentEvent = typeof ctx.dispatchDocumentEvent === 'function' ? ctx.dispatchDocumentEvent : null;
  const reportError = typeof ctx.reportError === 'function' ? ctx.reportError : () => null;
  const defaultEvaluator = typeof ctx.defaultEvaluator === 'function' ? ctx.defaultEvaluator : null;
  const defaultLoadBytes = typeof ctx.defaultLoadBytes === 'function' ? ctx.defaultLoadBytes : null;

  function resolveLoader(runOptions) {
    for (const candidate of [runOptions.loadBytes, runOptions.loadScript, runOptions.fetchBytes]) {
      if (typeof candidate === 'function') return candidate;
    }
    if (typeof runOptions.fetch === 'function') {
      return (url) => runOptions.fetch(url);
    }
    return defaultLoadBytes;
  }

  function resolveEvaluator(runOptions) {
    if (typeof runOptions.evaluate === 'function') return runOptions.evaluate;
    if (typeof runOptions.evaluator === 'function') return runOptions.evaluator;
    return defaultEvaluator;
  }

  return function runScripts(runOptions) {
    const options = runOptions === undefined || runOptions === null
      ? {}
      : (typeof runOptions === 'function' ? { evaluate: runOptions } : runOptions);
    if (typeof options !== 'object') {
      return Promise.reject(new TypeError('runScripts options must be an object'));
    }
    const elements = collectScriptElements(doc);
    const evaluate = resolveEvaluator(options);
    const hasExecutableScript = elements.some((el) => classifyScript(el).kind !== 'unsupported');
    if (typeof evaluate !== 'function' && hasExecutableScript) {
      return Promise.reject(new Error('AirWebHost.runScripts requires an injected evaluator function'));
    }
    const loadBytes = resolveLoader(options);
    const stopOnError = options.stopOnError === true;

    const runErrors = [];
    let executed = 0;
    let failed = 0;
    let skipped = 0;
    let stopped = false;

    const plans = elements.map((el, index) => {
      const classified = classifyScript(el);
      const rawSrc = attrOf(el, 'src');
      const external = rawSrc !== null && rawSrc.trim() !== '';
      const entry = {
        index,
        kind: external ? 'external' : 'inline',
        type: classified.kind,
        scriptType: normalizeScriptType(attrOf(el, 'type')) || 'text/javascript',
        src: null,
        rawSrc: external ? rawSrc : null,
        status: classified.kind === 'unsupported' ? 'skipped' : 'pending',
        reason: classified.reason,
        error: null,
      };
      if (classified.kind === 'unsupported') skipped += 1;
      return { el, index, kind: classified.kind, external, rawSrc: external ? rawSrc : null, entry };
    });
    const queue = plans.filter((plan) => plan.kind === 'classic')
      .concat(plans.filter((plan) => plan.kind === 'module'));

    if (doc && typeof doc === 'object') doc.readyState = 'loading';

    function fail(plan, phase, error, filename, extra = {}) {
      failed += 1;
      const record = reportError({
        phase,
        error,
        message: extra.message !== undefined ? extra.message : (error && error.message ? error.message : String(error)),
        filename,
        lineno: 0,
        colno: 0,
        code: extra.code || (error && error.code ? error.code : null),
        src: extra.src !== undefined ? extra.src : (plan.entry.src || null),
        index: plan.index,
      });
      if (record) runErrors.push(record);
      plan.entry.status = 'failed';
      plan.entry.error = record || { phase, message: extra.message || String(error), code: extra.code || null };
      return false;
    }

    function failLoad(plan, url, rawError) {
      const message = `Script load failed for ${url}: ${rawError && rawError.message ? rawError.message : String(rawError)}`;
      const wrapped = new Error(message);
      wrapped.code = 'SCRIPT_LOAD_ERROR';
      wrapped.cause = rawError;
      return fail(plan, 'load', wrapped, url, { code: wrapped.code, src: url });
    }

    function unsupportedLoadedError(url) {
      const err = new Error(`Script load failed for ${url}: loader returned unsupported data`);
      err.code = 'SCRIPT_LOAD_ERROR';
      return err;
    }

    function executePlan(plan, done) {
      const entry = plan.entry;
      const pageHref = getHref();
      const documentBase = resolveDocumentBase(doc, pageHref);
      let url = pageHref;
      if (plan.external) {
        url = resolveUrl(plan.rawSrc, documentBase);
        entry.src = url;
      }
      const meta = {
        index: plan.index,
        kind: plan.kind === 'module' ? 'module' : 'classic',
        type: entry.kind,
        src: plan.external ? url : null,
        rawSrc: plan.rawSrc,
        url,
        deferred: plan.kind === 'module',
      };

      function markExecuted() {
        entry.status = 'executed';
        executed += 1;
        done(true);
      }

      function failEvaluate(err) {
        done(fail(plan, 'evaluate', err, url, {
          code: err && err.code ? err.code : 'SCRIPT_EVALUATION_ERROR',
          src: plan.external ? url : null,
        }));
      }

      function afterCode(code) {
        if (plan.kind === 'module') {
          const hit = detectModuleImportsExports(code);
          if (hit) {
            const err = new Error(`Module script ${plan.external ? url : 'inline'} uses unsupported ${hit.construct} syntax (${hit.detail})`);
            err.code = 'MODULE_IMPORT_EXPORT_UNSUPPORTED';
            err.construct = hit.construct;
            done(fail(plan, 'module-syntax', err, url, { code: err.code, src: plan.external ? url : null }));
            return;
          }
        }
        let result;
        try {
          result = evaluate.call(win, code, win, meta);
        } catch (err) {
          failEvaluate(err);
          return;
        }
        if (isThenable(result)) {
          Promise.resolve(result).then(markExecuted, failEvaluate);
          return;
        }
        markExecuted();
      }

      function afterData(data) {
        const decoded = decodeUtf8Bytes(data);
        if (decoded === null) {
          done(fail(plan, 'load', unsupportedLoadedError(url), url, { code: 'SCRIPT_LOAD_ERROR', src: url }));
          return;
        }
        afterCode(decoded);
      }

      function afterResponse(response) {
        const rejected = response.ok === false
          || (response.ok === undefined && Number.isFinite(response.status) && response.status >= 400);
        if (rejected) {
          const err = responseLoadError(response, url);
          done(fail(plan, 'load', err, url, { code: err.code, src: url }));
          return;
        }
        let read;
        try {
          read = typeof response.arrayBuffer === 'function' ? response.arrayBuffer() : response.text();
        } catch (err) {
          done(failLoad(plan, url, err));
          return;
        }
        if (isThenable(read)) {
          Promise.resolve(read).then(afterData, (err) => { done(failLoad(plan, url, err)); });
          return;
        }
        afterData(read);
      }

      function afterLoaded(loaded) {
        if (isResponseLike(loaded)) {
          afterResponse(loaded);
          return;
        }
        afterData(loaded);
      }

      if (plan.external) {
        if (typeof loadBytes !== 'function') {
          const err = new Error(`AirWebHost.runScripts: no loader available for script ${url}`);
          err.code = 'SCRIPT_LOADER_MISSING';
          done(fail(plan, 'load', err, url, { code: err.code, src: url }));
          return;
        }
        let loaded;
        try {
          loaded = loadBytes(url, meta);
        } catch (err) {
          done(failLoad(plan, url, err));
          return;
        }
        if (isThenable(loaded)) {
          Promise.resolve(loaded).then(afterLoaded, (err) => { done(failLoad(plan, url, err)); });
          return;
        }
        afterLoaded(loaded);
        return;
      }
      afterCode(String(plan.el.textContent == null ? '' : plan.el.textContent));
    }

    let index = 0;
    let asyncMode = false;
    let finished = false;
    let syncSummary = null;
    let resolveOuter = null;
    let rejectOuter = null;
    const outer = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    function finishRun() {
      if (finished) return;
      finished = true;
      if (stopped) {
        for (const plan of plans) {
          if (plan.entry.status === 'pending') plan.entry.status = 'stopped';
        }
      }
      if (doc && typeof doc === 'object') doc.readyState = 'interactive';
      const domContentLoaded = new VEvent('DOMContentLoaded', { bubbles: true, cancelable: false });
      if (dispatchDocumentEvent) {
        try { dispatchDocumentEvent(domContentLoaded); } catch { /* document listener failures are isolated */ }
      } else {
        try { doc.dispatchEvent(domContentLoaded); } catch { /* document listener failures are isolated */ }
        dispatchWindowBubbled(domContentLoaded);
      }

      if (doc && typeof doc === 'object') doc.readyState = 'complete';
      const loadEvent = new VEvent('load', { bubbles: false, cancelable: false });
      dispatchWindowEvent(loadEvent);
      if (typeof win.onload === 'function') {
        try {
          win.onload.call(win, loadEvent);
        } catch (err) {
          const record = reportError({
            phase: 'onload',
            error: err,
            message: err && err.message ? String(err.message) : String(err),
            filename: getHref(),
            lineno: 0,
            colno: 0,
          });
          if (record) runErrors.push(record);
        }
      }
      const summary = {
        executed,
        failed,
        skipped,
        stopped,
        errors: runErrors,
        entries: plans.map((plan) => plan.entry),
      };
      if (asyncMode) resolveOuter(summary);
      else syncSummary = summary;
    }

    function runLoop() {
      while (!stopped && index < queue.length) {
        const plan = queue[index];
        let sync = true;
        let completedSync = false;
        executePlan(plan, (ok) => {
          if (!ok && stopOnError) stopped = true;
          if (sync) {
            completedSync = true;
            return;
          }
          index += 1;
          try {
            runLoop();
          } catch (err) {
            rejectOuter(err);
          }
        });
        sync = false;
        if (!completedSync) {
          asyncMode = true;
          return;
        }
        index += 1;
      }
      finishRun();
    }

    try {
      runLoop();
    } catch (err) {
      return Promise.reject(err);
    }
    if (asyncMode) return outer;
    return Promise.resolve(syncSummary);
  };
}
