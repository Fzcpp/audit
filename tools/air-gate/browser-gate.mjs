/**
 * Browser AIR1 gate runner with an injectable page driver (ADR-026).
 *
 * Driver adapter contract (plain JS object; no browser automation library import here):
 * - evaluate(fnOrScript) -> JSON-serializable value (or Promise of it). Required.
 *   The runner passes a self-contained expression string produced by
 *   buildBrowserProbeScript(); set config.evaluateMode = 'function' to pass the
 *   collectAirBrowserEvidenceInPage function instead (uses default params).
 * - screenshotPng() -> Uint8Array / Buffer / ArrayBuffer (or Promise). Required
 *   when a golden PNG is configured; optional otherwise (still captured for
 *   evidence when present).
 * - consoleMessages() -> array of { type|level, text } or strings (optional;
 *   if present, any error-level entry fails the console gate).
 * - errors() -> array of uncaught page errors (optional; non-empty always fails).
 * - close() -> optional cleanup, called only when config.closeDriver === true.
 *
 * Gate policy & config fields (all optional unless noted):
 * - canvasId (default 'air-canvas'): the single visible screen canvas must have
 *   this exact non-empty id, consistent across canvasId, canvas.id and every
 *   canvases[i].id. Nested probe.zeroDom fields, when present, must be plain data
 *   that agree with the top-level probe fields (never masking missing top-level
 *   channels or overriding them). Zero-DOM always requires queryLog array,
 *   visibleNonCanvas array, canvasCount=1, visibleCanvasCount=1, canvasVisible=true,
 *   probe.canvas and canvases[i] plain objects with id/visible/width/height/
 *   clientWidth/clientHeight (all positive and matching top-level sizes).
 * - requireReady (default true), requireRenderedRuns (default true), minFrameCount
 * - requireZeroConsoleErrors (default: fail when any console error channel is
 *   present and non-zero; explicit true also fails if no channel is available).
 *   When probe.consoleErrorCount (or probe.zeroDom.consoleErrorCount) is reported
 *   non-null it must be an integer >= 0; negative or non-integer counts fail closed,
 *   maxConsoleErrors (required finite integer >= 0 when requireZeroConsoleErrors === false)
 * - goldenPng / golden: golden PNG bytes (Uint8Array/ArrayBuffer) for pixel gate.
 *   Only when omitted is the pixel gate marked skipped (pass:true, status:'skipped').
 * - pixelThresholds (or thresholds / pixel.thresholds): partial overrides of
 *   DEFAULT_PIXEL_THRESHOLDS; pixelTolerance (default 0) for per-pixel channel tolerance.
 * - expectedRuns (or expected): expected text items for recall gate; recallThresholds
 *   (or recallThresholds/thresholds.recall) overrides strict default threshold=1.
 *   Without expectedRuns the recall gate is explicitly marked skipped (unless
 *   requireRecall === true, which fails closed).
 * - frameBudget: { maxP99Ms?, maxP95Ms?, maxMeanMs?, maxFrameMs?, minSamples? } with
 *   at least one of those keys set and no unknown keys. Without frameBudget the
 *   frame-budget gate is explicitly marked skipped while frame sample stats are
 *   still reported in metrics.frames.
 * - drive: optional { frameCount, deltaMs, startTimeMs } to advance a deterministic
 *   virtual clock in page via driver.evaluate before sampling.
 */

import {
  AUDIT_GLOBAL_NAME,
  AUDIT_ENGINE_TAG,
  LAST_FRAME_REQUIRED_FIELDS,
  TIMING_REQUIRED_FIELDS,
} from '../../src/air-contracts/diagnostics-contract.mjs';
import { decodePng, computeDiffStats, evaluatePixelGate } from './png-diff.mjs';
import { checkDiagnosticsSnapshot, validateDiagnosticsSnapshot } from './diagnostics-check.mjs';
import { evaluateRenderRunGate, assertNoDomUiEvidence } from './render-run-check.mjs';
import { evaluateRecallGate } from './recall.mjs';
import { createVirtualClock } from './virtual-clock.mjs';

export const BROWSER_GATE_SCHEMA = 'air-browser-gate/1';
export const SCREEN_CANVAS_ID = 'air-canvas';
export const BROWSER_GATE_IDS = Object.freeze([
  'probe',
  'zero-dom',
  'diagnostics',
  'render-runs',
  'recall',
  'pixel',
  'frame-budget',
  'console',
]);
export const DEFAULT_PIXEL_THRESHOLDS = Object.freeze({
  maxDiffPixels: 0,
  maxDiffRatio: 0,
  maxChannelDiff: 0,
  maxInkMass: 0,
});

export const BROWSER_GATE_CONFIG_KEYS = Object.freeze([
  'canvasId',
  'closeDriver',
  'drive',
  'evaluateMode',
  'expected',
  'expectedRuns',
  'frameBudget',
  'golden',
  'goldenPng',
  'maxConsoleErrors',
  'minFrameCount',
  'pixel',
  'pixelThresholds',
  'pixelTolerance',
  'recall',
  'recallThresholds',
  'requireConsoleChannel',
  'requirePixelGate',
  'requireReady',
  'requireRecall',
  'requireRenderedRuns',
  'requireZeroConsoleErrors',
  'strictConfig',
  'thresholds',
  'requireCanvasId',
  'globalName',
]);

const DEFAULT_PROBE_LIMITS = Object.freeze({
  maxVisibleNonCanvas: 20,
  maxCanvases: 16,
  maxQueryLog: 200,
  maxFrameSamples: 10000,
});

const MAX_SERIALIZABLE_DEPTH = 64;
const MAX_SERIALIZABLE_NODES = 200000;

export class BrowserGateError extends Error {
  constructor(message, report) {
    super(message);
    this.name = 'BrowserGateError';
    this.report = report ?? null;
    this.failedGates = report && Array.isArray(report.gates)
      ? report.gates.filter((g) => g && g.pass !== true).map((g) => g.id)
      : [];
  }
}

function isPlainObjectLike(v) {
  try {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto === null) return true;
    return Object.getPrototypeOf(proto) === null && Object.prototype.toString.call(v) === '[object Object]';
  } catch {
    return false;
  }
}

function decodeBase64ToBytes(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/=\s]*$/.test(text)) {
    throw new TypeError('screenshot base64 string is invalid');
  }
  const clean = text.replace(/\s+/g, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    const pad = chunk.endsWith('==') ? 2 : (chunk.endsWith('=') ? 1 : 0);
    let bits = 0;
    let chars = 0;
    for (let j = 0; j < chunk.length; j++) {
      const ch = chunk[j];
      if (ch === '=') break;
      const val = alphabet.indexOf(ch);
      if (val < 0) throw new TypeError('screenshot base64 contains invalid character');
      bits = (bits << 6) | val;
      chars += 1;
    }
    bits <<= (4 - chars) * 6;
    const byteCount = 3 - pad;
    for (let k = 0; k < byteCount; k++) {
      out.push((bits >>> ((2 - k) * 8)) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function safeShallowCopy(obj) {
  const out = {};
  try {
    for (const key of Object.keys(obj)) {
      let value;
      try {
        value = obj[key];
      } catch {
        value = undefined;
      }
      Object.defineProperty(out, key, {
        value, enumerable: true, writable: true, configurable: true,
      });
    }
  } catch {
    return {};
  }
  return out;
}

function safeGetProp(obj, key) {
  try {
    return obj === null || obj === undefined ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function own(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function pickOwn(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (own(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}...` : value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function errorMessage(err) {
  try {
    if (err && typeof err.message === 'string' && err.message.length > 0) return err.message.slice(0, 500);
    return String(err).slice(0, 500);
  } catch {
    return 'unknown error';
  }
}

function dedupe(list) {
  return [...new Set(list)];
}

/**
 * Non-recursive cycle-aware JSON-serializability audit. Fails closed on circular
 * references, BigInt/function/symbol, undefined, NaN/Infinity, non-plain objects,
 * deep chains, huge node counts, and throwing getters/proxies — never throws.
 */
export function inspectSerializable(value, rootLabel = '$') {
  const errors = [];
  const ancestors = new WeakSet();
  const stack = [{ kind: 'enter', value, path: rootLabel, depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    try {
      if (frame.kind === 'exit') {
        ancestors.delete(frame.value);
        continue;
      }
      const { value: v, path, depth } = frame;
      visited += 1;
      if (visited > MAX_SERIALIZABLE_NODES) {
        errors.push(`${rootLabel}: node budget ${MAX_SERIALIZABLE_NODES} exceeded (fail-closed)`);
        break;
      }
      if (v === undefined) {
        errors.push(`${path}: undefined is not JSON-serializable (use explicit null)`);
        continue;
      }
      if (v === null) continue;
      const t = typeof v;
      if (t === 'string' || t === 'boolean') continue;
      if (t === 'number') {
        if (!Number.isFinite(v)) errors.push(`${path}: non-finite number (${String(v)}) is forbidden`);
        continue;
      }
      if (t === 'bigint' || t === 'function' || t === 'symbol') {
        errors.push(`${path}: ${t} is not JSON-serializable`);
        continue;
      }
      if (depth > MAX_SERIALIZABLE_DEPTH) {
        errors.push(`${path}: max depth ${MAX_SERIALIZABLE_DEPTH} exceeded (fail-closed)`);
        continue;
      }
      const isArr = Array.isArray(v);
      if (!isArr && !isPlainObjectLike(v)) {
        errors.push(`${path}: non-plain object is not plain JSON evidence`);
        continue;
      }
      if (ancestors.has(v)) {
        errors.push(`${path}: circular reference detected (fail-closed)`);
        continue;
      }
      ancestors.add(v);
      stack.push({ kind: 'exit', value: v });
      let keys;
      if (isArr) {
        keys = [];
        for (let i = 0; i < v.length; i++) keys.push(i);
        for (const k of Object.keys(v)) {
          if (!/^(0|[1-9]\d*)$/.test(k) || Number(k) >= v.length) keys.push(k);
        }
      } else {
        keys = Object.keys(v);
      }
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        const childPath = isArr && typeof key === 'number' ? `${path}[${key}]` : `${path}.${String(key)}`;
        try {
          stack.push({ kind: 'enter', value: v[key], path: childPath, depth: depth + 1 });
        } catch (err) {
          errors.push(`${childPath}: property read threw: ${errorMessage(err)}`);
        }
      }
    } catch (err) {
      errors.push(`${frame.path || rootLabel}: inspection error (fail-closed): ${errorMessage(err)}`);
    }
  }
  const unique = dedupe(errors);
  return { ok: unique.length === 0, errors: unique };
}

/**
 * Deterministic deep copy into plain JSON data with sorted object keys so
 * JSON.stringify(report) is stable regardless of probe key insertion order.
 * Call only after inspectSerializable(...).ok === true.
 */
function toStableJson(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_SERIALIZABLE_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    return value.map((item) => toStableJson(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const child = toStableJson(value[key], depth + 1);
    Object.defineProperty(out, key, { value: child, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function jsonValuesEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  try {
    return JSON.stringify(toStableJson(a)) === JSON.stringify(toStableJson(b));
  } catch {
    return false;
  }
}

/**
 * Guarded deep copy of an already-inspected value into fresh plain objects and
 * arrays with data properties only (no getters/Proxies). Every read is inside the
 * outer try/catch so a stateful getter or Proxy trap fails closed instead of
 * leaking into later gate evaluation.
 */
function snapshotPlainJson(value, rootLabel = '$') {
  const ancestors = new WeakSet();
  function cloneNode(v, path, depth) {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') {
      if (!Number.isFinite(v)) throw new TypeError(`${path}: non-finite number`);
      return v;
    }
    if (t !== 'object') throw new TypeError(`${path}: ${t} is not plain JSON data`);
    if (depth > MAX_SERIALIZABLE_DEPTH) throw new TypeError(`${path}: max depth ${MAX_SERIALIZABLE_DEPTH} exceeded`);
    if (ancestors.has(v)) throw new TypeError(`${path}: circular reference`);
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        const len = v.length;
        if (!Number.isInteger(len) || len < 0 || len > MAX_SERIALIZABLE_NODES) {
          throw new TypeError(`${path}: invalid array length`);
        }
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
          out[i] = cloneNode(v[i], `${path}[${i}]`, depth + 1);
        }
        return out;
      }
      if (!isPlainObjectLike(v)) throw new TypeError(`${path}: non-plain object`);
      const keys = Object.keys(v);
      const out = {};
      for (const key of keys) {
        const child = cloneNode(v[key], `${path}.${String(key)}`, depth + 1);
        Object.defineProperty(out, key, { value: child, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      ancestors.delete(v);
    }
  }
  try {
    return { ok: true, value: cloneNode(value, rootLabel, 0), errors: [] };
  } catch (err) {
    return { ok: false, value: null, errors: [`${rootLabel} snapshot failed: ${errorMessage(err)}`] };
  }
}

/**
 * Self-contained in-page probe. Runs inside the target page (no Node imports,
 * no outer closures). Reads window.__audit (params.globalName), canvas layout,
 * visible non-canvas elements, optional query log / frame samples / console
 * error counters. Returns a plain JSON-serializable object.
 */
export function collectAirBrowserEvidenceInPage(rawParams) {
  const params = rawParams && typeof rawParams === 'object' ? rawParams : {};
  const canvasId = typeof params.canvasId === 'string' && params.canvasId ? params.canvasId : 'air-canvas';
  const globalName = typeof params.globalName === 'string' && params.globalName ? params.globalName : '__audit';
  const maxVisibleNonCanvas = Number.isInteger(params.maxVisibleNonCanvas) && params.maxVisibleNonCanvas > 0
    ? Math.min(params.maxVisibleNonCanvas, 1000)
    : 20;
  const maxCanvases = Number.isInteger(params.maxCanvases) && params.maxCanvases > 0 ? params.maxCanvases : 16;
  const maxQueryLog = Number.isInteger(params.maxQueryLog) && params.maxQueryLog > 0 ? params.maxQueryLog : 200;
  const maxFrameSamples = Number.isInteger(params.maxFrameSamples) && params.maxFrameSamples > 0 ? params.maxFrameSamples : 10000;

  const root = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {});
  const doc = root.document || null;

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch (_err) {
      return fallback;
    }
  }

  function computedVisibility(el) {
    if (!el || typeof el !== 'object') return { visible: false, rectOk: false };
    const style = typeof root.getComputedStyle === 'function'
      ? safeCall(() => root.getComputedStyle(el), null)
      : (el.style || null);
    const display = style && style.display;
    const visibility = style && style.visibility;
    const opacity = style && style.opacity;
    if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') {
      return { visible: false, rectOk: false };
    }
    if (opacity !== undefined && opacity !== null && opacity !== '' && Number(opacity) === 0) {
      return { visible: false, rectOk: false };
    }
    let rectW = 0;
    let rectH = 0;
    let hasRect = false;
    if (typeof el.getBoundingClientRect === 'function') {
      const r = safeCall(() => el.getBoundingClientRect(), null);
      if (r && typeof r === 'object') {
        rectW = Number(r.width) || 0;
        rectH = Number(r.height) || 0;
        hasRect = true;
      }
    }
    const cw = Number(el.clientWidth);
    const ch = Number(el.clientHeight);
    const ow = Number(el.offsetWidth);
    const oh = Number(el.offsetHeight);
    const clientOk = Number.isFinite(cw) && cw > 0 && Number.isFinite(ch) && ch > 0;
    const rectOkSize = hasRect && rectW > 0 && rectH > 0;
    const offsetOk = Number.isFinite(ow) && ow > 0 && Number.isFinite(oh) && oh > 0;
    let hasClientRects = false;
    if (typeof el.getClientRects === 'function') {
      const rects = safeCall(() => el.getClientRects(), null);
      if (rects && typeof rects.length === 'number' && rects.length > 0) hasClientRects = true;
    }
    let sizeOk = clientOk || rectOkSize || (offsetOk && hasClientRects);
    const attrHidden = safeCall(() => (typeof el.getAttribute === 'function' ? el.getAttribute('hidden') : null), null);
    if (attrHidden !== null && attrHidden !== undefined) sizeOk = false;
    return { visible: sizeOk, rectOk: hasClientRects || rectOkSize, clientWidth: Number.isFinite(cw) ? cw : 0, clientHeight: Number.isFinite(ch) ? ch : 0, rectWidth: rectW, rectHeight: rectH };
  }

  function describeCanvasBox(el, visInfo) {
    const cw = Number(el && el.clientWidth);
    const ch = Number(el && el.clientHeight);
    return {
      id: el && typeof el.id === 'string' ? el.id : '',
      width: Number(el && el.width) || 0,
      height: Number(el && el.height) || 0,
      clientWidth: Number.isFinite(cw) ? cw : 0,
      clientHeight: Number.isFinite(ch) ? ch : 0,
      rectWidth: visInfo.rectWidth,
      rectHeight: visInfo.rectHeight,
      visible: visInfo.visible === true,
    };
  }

  function describeElement(el) {
    const tag = safeCall(() => String(el.tagName || 'UNKNOWN').toUpperCase(), 'UNKNOWN');
    const id = typeof el.id === 'string' && el.id ? `#${el.id}` : '';
    let cls = '';
    try {
      const raw = typeof el.className === 'string' ? el.className : '';
      const tokens = raw.trim().split(/\s+/).filter(Boolean).slice(0, 3);
      if (tokens.length > 0) cls = `.${tokens.join('.')}`;
    } catch (_err) {
      cls = '';
    }
    return `${tag}${id}${cls}`;
  }

  const NON_UI_TAGS = new Set(['HTML', 'BODY', 'HEAD', 'META', 'TITLE', 'STYLE', 'SCRIPT', 'LINK', 'BASE', 'NOSCRIPT', 'TEMPLATE']);

  let canvasEls = [];
  let allEls = [];
  if (doc && typeof doc.querySelectorAll === 'function') {
    canvasEls = safeCall(() => Array.from(doc.querySelectorAll('canvas')), []);
    allEls = safeCall(() => Array.from(doc.querySelectorAll('*')), []);
  } else if (doc && typeof doc.getElementsByTagName === 'function') {
    canvasEls = safeCall(() => Array.from(doc.getElementsByTagName('canvas')), []);
    allEls = safeCall(() => Array.from(doc.getElementsByTagName('*')), []);
  }

  const canvases = [];
  let visibleCanvasCount = 0;
  for (let i = 0; i < canvasEls.length; i++) {
    const el = canvasEls[i];
    const visInfo = computedVisibility(el);
    if (visInfo.visible) visibleCanvasCount += 1;
    if (canvases.length < maxCanvases) {
      canvases.push({ index: i, tagName: 'CANVAS', ...describeCanvasBox(el, visInfo) });
    }
  }

  let primaryCanvas = null;
  for (let i = 0; i < canvasEls.length; i++) {
    if (canvasEls[i] && canvasEls[i].id === canvasId) {
      primaryCanvas = canvasEls[i];
      break;
    }
  }
  if (!primaryCanvas && canvasEls.length === 1) primaryCanvas = canvasEls[0];

  const visibleNonCanvas = [];
  let visibleNonCanvasCount = 0;
  for (let i = 0; i < allEls.length; i++) {
    const el = allEls[i];
    if (!el || el.tagName === 'CANVAS') continue;
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (NON_UI_TAGS.has(tag)) continue;
    if (!computedVisibility(el).visible) continue;
    visibleNonCanvasCount += 1;
    if (visibleNonCanvas.length < maxVisibleNonCanvas) visibleNonCanvas.push(describeElement(el));
  }

  let queryLog = [];
  let queryLogSource = 'none';
  const queryLogCandidates = ['__domQueryLog', '__auditQueryLog', '__airQueryLog', '__queryLog'];
  for (const key of queryLogCandidates) {
    const val = safeCall(() => root[key], undefined);
    if (Array.isArray(val)) {
      queryLog = val.slice(0, maxQueryLog);
      queryLogSource = `globalThis.${key}`;
      break;
    }
  }

  let diagnostics = null;
  let diagnosticsPresent = false;
  let diagnosticsSerializable = false;
  let diagnosticsError = null;
  const rawDiag = safeCall(() => root[globalName], undefined);
  if (rawDiag !== undefined && rawDiag !== null) {
    diagnosticsPresent = true;
    try {
      const text = JSON.stringify(rawDiag);
      if (typeof text !== 'string') throw new Error('JSON.stringify returned non-string');
      diagnostics = JSON.parse(text);
      diagnosticsSerializable = true;
    } catch (err) {
      diagnostics = null;
      diagnosticsSerializable = false;
      diagnosticsError = err && err.message ? String(err.message) : 'window.__audit is not JSON-serializable';
    }
  }

  let frameSamples = null;
  let frameSamplesValid = true;
  const sampleCandidates = [
    () => (rawDiag && typeof rawDiag === 'object' ? rawDiag.frameSamples : undefined),
    () => (rawDiag && typeof rawDiag === 'object' ? rawDiag.frameTimes : undefined),
    () => root.__airFrameSamples,
    () => root.__auditFrameSamples,
  ];
  for (const getSamples of sampleCandidates) {
    const candidate = safeCall(getSamples, undefined);
    if (candidate !== undefined && candidate !== null) {
      if (!Array.isArray(candidate)) {
        frameSamplesValid = false;
        frameSamples = [];
        break;
      }
      const sliced = candidate.slice(0, maxFrameSamples);
      const out = [];
      for (const item of sliced) {
        const v = item && typeof item === 'object' ? item.frameMs : item;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          frameSamplesValid = false;
          out.push(typeof v === 'number' && Number.isFinite(v) ? v : null);
        } else {
          out.push(v);
        }
      }
      frameSamples = out;
      break;
    }
  }

  let consoleErrorCount = null;
  const consoleCounter = safeCall(() => root.__airConsoleErrorCount, undefined);
  if (Number.isInteger(consoleCounter) && consoleCounter >= 0) {
    consoleErrorCount = consoleCounter;
  }

  const primaryVisInfo = primaryCanvas ? computedVisibility(primaryCanvas) : null;
  const canvasVisible = primaryVisInfo ? primaryVisInfo.visible : false;
  const primaryBox = primaryCanvas ? describeCanvasBox(primaryCanvas, primaryVisInfo) : null;

  return {
    canvasCount: canvasEls.length,
    visibleCanvasCount,
    canvasId: primaryCanvas && typeof primaryCanvas.id === 'string' ? primaryCanvas.id : '',
    canvas: primaryBox,
    canvasWidth: primaryBox ? primaryBox.width : 0,
    canvasHeight: primaryBox ? primaryBox.height : 0,
    canvasClientWidth: primaryBox ? primaryBox.clientWidth : 0,
    canvasClientHeight: primaryBox ? primaryBox.clientHeight : 0,
    canvasRectWidth: primaryBox ? primaryBox.rectWidth : 0,
    canvasRectHeight: primaryBox ? primaryBox.rectHeight : 0,
    canvasVisible,
    canvases,
    visibleNonCanvasCount,
    visibleNonCanvas,
    visibleNonCanvasTruncated: visibleNonCanvasCount > visibleNonCanvas.length,
    queryLog,
    queryLogSource,
    diagnosticsPresent,
    diagnostics,
    diagnosticsSerializable,
    diagnosticsError,
    frameSamples,
    frameSamplesValid,
    consoleErrorCount,
  };
}

export function buildBrowserProbeScript(options = {}) {
  const params = {
    canvasId: typeof options.canvasId === 'string' && options.canvasId ? options.canvasId : SCREEN_CANVAS_ID,
    globalName: typeof options.globalName === 'string' && options.globalName ? options.globalName : AUDIT_GLOBAL_NAME,
    maxVisibleNonCanvas: Number.isInteger(options.maxVisibleNonCanvas) && options.maxVisibleNonCanvas > 0
      ? options.maxVisibleNonCanvas
      : DEFAULT_PROBE_LIMITS.maxVisibleNonCanvas,
    maxCanvases: Number.isInteger(options.maxCanvases) && options.maxCanvases > 0
      ? options.maxCanvases
      : DEFAULT_PROBE_LIMITS.maxCanvases,
    maxQueryLog: Number.isInteger(options.maxQueryLog) && options.maxQueryLog > 0
      ? options.maxQueryLog
      : DEFAULT_PROBE_LIMITS.maxQueryLog,
    maxFrameSamples: Number.isInteger(options.maxFrameSamples) && options.maxFrameSamples > 0
      ? options.maxFrameSamples
      : DEFAULT_PROBE_LIMITS.maxFrameSamples,
  };
  return `(${collectAirBrowserEvidenceInPage.toString()})(${JSON.stringify(params)})`;
}

function makeFrameStepScript(deltaMs, frameTimestamp) {
  return `(() => {
  const root = typeof globalThis !== 'undefined' ? globalThis : {};
  const dt = ${JSON.stringify(deltaMs)};
  const ts = ${JSON.stringify(frameTimestamp)};
  if (typeof root.__airStepFrame === 'function') { root.__airStepFrame(dt, ts); return true; }
  if (root.__airRuntime && typeof root.__airRuntime.stepFrame === 'function') { root.__airRuntime.stepFrame(dt, ts); return true; }
  if (typeof root.__airAdvanceTime === 'function') { root.__airAdvanceTime(dt); return true; }
  return false;
})()`;
}

async function driveVirtualClockInPage(driver, driveConfig) {
  const evaluateFn = safeGetProp(driver, 'evaluate');
  const clock = createVirtualClock({ startTimeMs: driveConfig.startTimeMs ?? 0 });
  const frameCount = driveConfig.frameCount;
  const deltaMs = driveConfig.deltaMs ?? 16.666666666666668;
  const stepped = [];
  for (let i = 0; i < frameCount; i++) {
    const step = clock.tick(deltaMs);
    const script = makeFrameStepScript(deltaMs, step.timestamp);
    const advanced = await evaluateFn.call(driver, script);
    if (advanced !== true) {
      return { ok: false, completedFrames: i, reason: `in-page virtual step hook missing or returned non-true at frame ${i}` };
    }
    stepped.push(step.timestamp);
  }
  return { ok: true, completedFrames: frameCount, timestamps: stepped };
}

function percentileFromSorted(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function summarizeFrameSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { ok: false, count: 0, mean: null, min: null, max: null, p50: null, p95: null, p99: null };
  }
  for (const v of samples) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      return { ok: false, count: 0, mean: null, min: null, max: null, p50: null, p95: null, p99: null };
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    ok: true,
    count: sorted.length,
    mean: sum / sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p50: percentileFromSorted(sorted, 50),
    p95: percentileFromSorted(sorted, 95),
    p99: percentileFromSorted(sorted, 99),
  };
}

function extractLastFrameMetrics(diag) {
  if (!isPlainObjectLike(diag) || !isPlainObjectLike(diag.lastFrame)) return null;
  const out = {};
  for (const key of LAST_FRAME_REQUIRED_FIELDS) {
    const v = diag.lastFrame[key];
    out[key] = typeof v === 'number' && Number.isFinite(v) ? v : (v === null ? null : v ?? null);
  }
  return out;
}

function extractTimingMetrics(diag) {
  if (!isPlainObjectLike(diag) || !isPlainObjectLike(diag.timing)) return null;
  const out = {};
  for (const key of TIMING_REQUIRED_FIELDS) {
    const v = diag.timing[key];
    out[key] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return out;
}

function countConsoleErrors(messages) {
  if (!Array.isArray(messages)) return null;
  let count = 0;
  for (const entry of messages) {
    if (entry && typeof entry === 'object') {
      if (entry.type === 'error' || entry.level === 'error') count += 1;
    } else if (typeof entry === 'string' && /^(?:error|uncaught)\b/i.test(entry)) {
      count += 1;
    }
  }
  return count;
}

function toUint8Bytes(input, label) {
  if (input instanceof Uint8Array) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError(`${label} must be PNG bytes (Uint8Array / ArrayBuffer)`);
}

function extractGoldenInput(config, topLevelGolden) {
  if (config.goldenPng !== undefined && config.goldenPng !== null) return config.goldenPng;
  if (config.golden !== undefined && config.golden !== null) {
    if (isPlainObjectLike(config.golden) && config.golden.png !== undefined) return config.golden.png;
    return config.golden;
  }
  return topLevelGolden ?? null;
}

function extractPixelOptions(config) {
  const thresholdErrors = [];
  const hasPixelOwn = own(config, 'pixel') && config.pixel !== undefined && config.pixel !== null;
  if (hasPixelOwn && !isPlainObjectLike(config.pixel)) {
    thresholdErrors.push(`config.pixel must be a plain object when present, got ${describeValue(config.pixel)}`);
  }
  const pixelObj = isPlainObjectLike(config.pixel) ? config.pixel : {};
  for (const key of Object.keys(pixelObj)) {
    if (key !== 'thresholds' && key !== 'tolerance' && key !== 'golden' && key !== 'goldenPng') {
      thresholdErrors.push(`unknown pixel config key: ${key}`);
    }
  }
  // `config.thresholds` doubles as the recall namespace carrier when it holds
  // a `recall` sub-object (`thresholds.recall`); strip `recall` before treating
  // `config.thresholds` as pixel thresholds so the two never collide.
  const withoutRecallNs = (obj) => {
    if (!isPlainObjectLike(obj)) return obj;
    if (!Object.hasOwn(obj, 'recall')) return obj;
    const out = {};
    for (const k of Object.keys(obj)) {
      if (k !== 'recall') out[k] = obj[k];
    }
    return out;
  };
  let rawThresholds = {};
  const hasPixelThresholds = own(config, 'pixelThresholds') && config.pixelThresholds !== undefined;
  const hasThresholds = own(config, 'thresholds') && config.thresholds !== undefined;
  const pixelFromThresholds = hasThresholds ? withoutRecallNs(config.thresholds) : undefined;
  const hasPixelInThresholds = hasThresholds && (isPlainObjectLike(config.thresholds)
    ? Object.keys(pixelFromThresholds).length > 0 || !Object.hasOwn(config.thresholds, 'recall')
    : true);
  if (hasPixelThresholds) {
    if (hasPixelInThresholds && JSON.stringify(config.pixelThresholds) !== JSON.stringify(pixelFromThresholds)) {
      thresholdErrors.push('pixelThresholds and config.thresholds conflict (fail-closed)');
    }
    rawThresholds = config.pixelThresholds;
  } else if (hasPixelInThresholds) {
    rawThresholds = pixelFromThresholds;
  } else if (pixelObj.thresholds !== undefined) {
    rawThresholds = pixelObj.thresholds;
  }
  const merged = { ...DEFAULT_PIXEL_THRESHOLDS };
  if (!isPlainObjectLike(rawThresholds)) {
    thresholdErrors.push('pixelThresholds must be a plain object');
  } else {
    let entries = [];
    try {
      entries = Object.entries(rawThresholds);
    } catch (err) {
      thresholdErrors.push(`pixelThresholds entries could not be read: ${errorMessage(err)}`);
      entries = null;
    }
    if (Array.isArray(entries)) {
      for (const [key, value] of entries) {
        if (!Object.hasOwn(DEFAULT_PIXEL_THRESHOLDS, key)) {
          thresholdErrors.push(`unknown pixel threshold key: ${key}`);
        } else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          thresholdErrors.push(`pixel threshold ${key} must be a finite number >= 0`);
        } else if (key === 'maxDiffPixels' && !Number.isInteger(value)) {
          thresholdErrors.push(`pixel threshold ${key} must be an integer >= 0`);
        } else if ((key === 'maxDiffRatio' || key === 'maxInkMass') && value > 1) {
          thresholdErrors.push(`pixel threshold ${key} must be <= 1`);
        } else if (key === 'maxChannelDiff' && value > 255) {
          thresholdErrors.push(`pixel threshold ${key} must be <= 255`);
        } else {
          merged[key] = value;
        }
      }
    }
  }
  if (config.pixelTolerance !== undefined && pixelObj.tolerance !== undefined
    && config.pixelTolerance !== pixelObj.tolerance) {
    thresholdErrors.push('pixelTolerance and pixel.tolerance conflict (fail-closed)');
  }
  const tolerance = config.pixelTolerance ?? pixelObj.tolerance ?? 0;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    thresholdErrors.push(`pixelTolerance must be a finite number in [0, 255], got ${describeValue(tolerance)}`);
  }
  return { thresholds: merged, tolerance, thresholdErrors: dedupe(thresholdErrors) };
}

function extractRecallThresholds(config, outErrors) {
  const candidates = [];
  if (own(config, 'recallThresholds') && config.recallThresholds !== undefined && config.recallThresholds !== null) {
    candidates.push(['config.recallThresholds', config.recallThresholds]);
  }
  if (own(config, 'recall') && config.recall !== undefined && config.recall !== null) {
    candidates.push(['config.recall', config.recall]);
  }
  if (isPlainObjectLike(config.thresholds) && config.thresholds.recall !== undefined && config.thresholds.recall !== null) {
    candidates.push(['config.thresholds.recall', config.thresholds.recall]);
  }
  if (candidates.length === 0) return {};
  for (const [label, candidate] of candidates) {
    if (!isPlainObjectLike(candidate)) {
      outErrors.push(`${label} must be a plain object when present, got ${describeValue(candidate)}`);
      continue;
    }
  }
  const valid = candidates.filter(([, candidate]) => isPlainObjectLike(candidate));
  if (valid.length === 0) return { __invalidRecallConfig: true };
  const merged = {};
  for (const [, candidate] of valid) {
    for (const key of Object.keys(candidate)) merged[key] = candidate[key];
  }
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      if (JSON.stringify(valid[i][1]) !== JSON.stringify(valid[j][1])) {
        // Only conflicting values on shared keys conflict; disjoint partial
        // overrides merge deterministically.
        const a = valid[i][1];
        const b = valid[j][1];
        const sharedConflict = Object.keys(a).some((k) => Object.hasOwn(b, k) && a[k] !== b[k]);
        if (sharedConflict) outErrors.push(`${valid[i][0]} conflicts with ${valid[j][0]} (fail-closed)`);
      }
    }
  }
  return merged;
}

function validateBrowserConfigOptions(config, configInvalid) {
  const reasons = [];
  if (configInvalid) {
    reasons.push('config must be a plain object');
    return reasons;
  }
  const strict = config.strictConfig === true || config.strictConfig === 'reject';
  if (own(config, 'strictConfig') && config.strictConfig !== true && config.strictConfig !== false && config.strictConfig !== undefined) {
    reasons.push(`strictConfig must be a boolean when present, got ${describeValue(config.strictConfig)}`);
  }
  if (strict) {
    try {
      for (const key of Object.keys(config)) {
        if (!BROWSER_GATE_CONFIG_KEYS.includes(key)) {
          reasons.push(`unknown browser-gate config option: ${key}`);
        }
      }
    } catch (err) {
      reasons.push(`config keys could not be read: ${errorMessage(err)}`);
    }
  }
  if (own(config, 'requirePixelGate') && typeof config.requirePixelGate !== 'boolean' && config.requirePixelGate !== undefined) {
    reasons.push(`requirePixelGate must be a boolean when present, got ${describeValue(config.requirePixelGate)}`);
  }
  if (own(config, 'canvasId') && config.canvasId !== undefined
    && (typeof config.canvasId !== 'string' || config.canvasId.length === 0)) {
    reasons.push(`canvasId must be a non-empty string when present, got ${describeValue(config.canvasId)}`);
  }
  return reasons;
}

function evaluateFrameBudgetGate(frameBudget, frameSummary, samplesValid) {
  if (frameBudget === undefined || frameBudget === null) {
    return {
      pass: true,
      status: 'skipped',
      reasons: ['frame-budget gate skipped: no frameBudget thresholds configured'],
    };
  }
  if (!isPlainObjectLike(frameBudget)) {
    return { pass: false, status: 'evaluated', reasons: ['frameBudget config must be a plain object'] };
  }
  const reasons = [];
  const numericChecks = [
    ['maxP99Ms', 'p99', 'p99 frameMs'],
    ['maxP95Ms', 'p95', 'p95 frameMs'],
    ['maxMeanMs', 'mean', 'mean frameMs'],
    ['maxFrameMs', 'max', 'max frameMs'],
  ];
  const allowedKeys = new Set([...numericChecks.map(([k]) => k), 'minSamples']);
  let presentKnownKeys = 0;
  let keys = [];
  try {
    keys = Object.keys(frameBudget);
  } catch (err) {
    return { pass: false, status: 'evaluated', reasons: [`frameBudget keys could not be read: ${errorMessage(err)}`] };
  }
  for (const key of keys) {
    if (!allowedKeys.has(key)) reasons.push(`unknown frameBudget key: ${key}`);
  }
  for (const [cfgKey] of numericChecks) {
    if (own(frameBudget, cfgKey) && frameBudget[cfgKey] !== undefined) presentKnownKeys += 1;
  }
  if (own(frameBudget, 'minSamples') && frameBudget.minSamples !== undefined) presentKnownKeys += 1;
  if (presentKnownKeys === 0) {
    reasons.push('frameBudget must specify at least one threshold or minSamples (empty frameBudget is not allowed)');
  }
  if (!samplesValid || !frameSummary.ok || frameSummary.count === 0) {
    reasons.push('frame-budget gate requires non-empty finite frame samples (frameMs >= 0)');
  }
  for (const [cfgKey, statKey, label] of numericChecks) {
    if (!own(frameBudget, cfgKey)) continue;
    const limit = frameBudget[cfgKey];
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
      reasons.push(`frameBudget.${cfgKey} must be a finite number >= 0`);
      continue;
    }
    if (frameSummary[statKey] !== null && frameSummary[statKey] > limit) {
      reasons.push(`${label} ${frameSummary[statKey]} exceeds frameBudget.${cfgKey} ${limit}`);
    }
  }
  if (own(frameBudget, 'minSamples')) {
    if (!Number.isInteger(frameBudget.minSamples) || frameBudget.minSamples < 0) {
      reasons.push('frameBudget.minSamples must be an integer >= 0');
    } else if (frameSummary.count < frameBudget.minSamples) {
      reasons.push(`frame sample count ${frameSummary.count} is below frameBudget.minSamples ${frameBudget.minSamples}`);
    }
  }
  return { pass: reasons.length === 0, status: 'evaluated', reasons: dedupe(reasons) };
}

function makeGate(id, pass, reasons, status) {
  return {
    id,
    pass: Boolean(pass),
    status: status || 'evaluated',
    reasons: dedupe(reasons.map((r) => String(r))),
  };
}

/**
 * Runs the browser AIR1 gate suite against an injected page driver.
 * Never rejects: driver/probe/screenshot failures produce a fail-closed report.
 *
 * @param {{ driver: object, config?: object, goldenPng?: Uint8Array, expectedRuns?: Array }} args
 * @returns {Promise<{ schema: string, ok: boolean, gates: Array<{ id: string, pass: boolean, status: string, reasons: string[] }>, metrics: object, evidence: object }>}
 */
export async function runBrowserGate(args = {}, maybeConfig) {
  try {
    return await runBrowserGateInner(args, maybeConfig);
  } catch (err) {
    return failClosedReport(err);
  }
}

function failClosedReport(err) {
  const detail = errorMessage(err);
  const gates = BROWSER_GATE_IDS.map((id, index) => makeGate(
    id,
    false,
    [index === 0 ? `browser gate evaluation threw (fail-closed): ${detail}` : `gate not passed due to fail-closed evaluation error: ${detail}`],
    'evaluated',
  ));
  return {
    schema: BROWSER_GATE_SCHEMA,
    ok: false,
    gates,
    metrics: {},
    evidence: { zeroDom: null, diagnostics: null, screenshot: { ok: false, byteLength: null, width: null, height: null, error: `browser gate evaluation threw: ${detail}` } },
  };
}

async function runBrowserGateInner(args = {}, maybeConfig) {
  const argsIsObj = args !== null && typeof args === 'object' && !Array.isArray(args);
  const input = argsIsObj ? args : {};
  let driverSource = safeGetProp(input, 'driver');
  if (driverSource === undefined && typeof safeGetProp(input, 'evaluate') === 'function') {
    driverSource = input;
  }
  const rawConfig = safeGetProp(input, 'config') ?? (driverSource === input ? maybeConfig : undefined);
  const configInvalid = rawConfig !== undefined && rawConfig !== null && !isPlainObjectLike(rawConfig);
  const config = configInvalid || rawConfig === undefined || rawConfig === null ? {} : safeShallowCopy(rawConfig);
  const driverObj = driverSource !== null && (typeof driverSource === 'object' || typeof driverSource === 'function') ? driverSource : null;

  const probeReasons = validateBrowserConfigOptions(config, configInvalid);

  const canvasId = typeof config.canvasId === 'string' && config.canvasId ? config.canvasId : SCREEN_CANVAS_ID;
  let probeRaw = null;
  let probe = null;
  let probeSerializable = false;
  let driveResult = null;

  const evaluateFn = driverObj ? safeGetProp(driverObj, 'evaluate') : undefined;
  if (!driverObj || typeof evaluateFn !== 'function') {
    probeReasons.push('driver with evaluate(fnOrScript) method is required');
  } else {
    if (config.drive !== undefined && config.drive !== null) {
      if (!isPlainObjectLike(config.drive) || !Number.isInteger(config.drive.frameCount) || config.drive.frameCount < 0) {
        probeReasons.push('config.drive must be an object with integer frameCount >= 0');
      } else {
        try {
          driveResult = await driveVirtualClockInPage(driverObj, config.drive);
          if (!driveResult.ok) probeReasons.push(`virtual clock drive failed: ${driveResult.reason}`);
        } catch (err) {
          probeReasons.push(`virtual clock drive threw: ${errorMessage(err)}`);
        }
      }
    }
    try {
      let scriptArg;
      if (config.evaluateMode === 'function') {
        scriptArg = collectAirBrowserEvidenceInPage;
      } else if (config.evaluateMode !== undefined && config.evaluateMode !== 'string') {
        throw new Error(`invalid config.evaluateMode ${describeValue(config.evaluateMode)} (expected "string" or "function")`);
      } else {
        scriptArg = buildBrowserProbeScript({ canvasId, globalName: AUDIT_GLOBAL_NAME });
      }
      probeRaw = await Promise.resolve(evaluateFn.call(driverObj, scriptArg));
    } catch (err) {
      probeReasons.push(`driver.evaluate threw: ${errorMessage(err)}`);
      probeRaw = null;
    }
  }

  let parsedProbe = probeRaw;
  if (typeof probeRaw === 'string') {
    try {
      parsedProbe = JSON.parse(probeRaw);
    } catch (err) {
      probeReasons.push(`driver.evaluate returned a string that is not valid JSON: ${errorMessage(err)}`);
      parsedProbe = null;
    }
  }

  if (probeRaw !== null && probeRaw !== undefined) {
    const serialCheck = inspectSerializable(parsedProbe, 'probe');
    if (!serialCheck.ok) {
      probeReasons.push(...serialCheck.errors.map((e) => `probe not JSON-serializable: ${e}`));
    } else if (!isPlainObjectLike(parsedProbe)) {
      probeReasons.push(`probe result must be a plain object, got ${Array.isArray(parsedProbe) ? 'array' : describeValue(parsedProbe)}`);
    } else {
      const snap = snapshotPlainJson(parsedProbe, 'probe');
      if (!snap.ok) {
        probeReasons.push(...snap.errors.map((e) => `probe not JSON-serializable: ${e}`));
      } else {
        probe = snap.value;
        probeSerializable = true;
      }
    }
  } else if (probeReasons.length === 0) {
    probeReasons.push('driver.evaluate returned null/undefined instead of a probe object');
  }

  // Screenshot capture (needed for pixel gate; captured opportunistically for evidence).
  let screenshotBytes = null;
  let screenshotError = null;
  const screenshotFn = driverObj ? safeGetProp(driverObj, 'screenshotPng') : undefined;
  if (typeof screenshotFn === 'function') {
    try {
      const rawShot = await Promise.resolve(screenshotFn.call(driverObj));
      screenshotBytes = toUint8Bytes(rawShot, 'screenshotPng() result');
      if (screenshotBytes.byteLength === 0) screenshotError = 'screenshotPng() returned empty byte array';
    } catch (err) {
      screenshotError = `screenshotPng failed: ${errorMessage(err)}`;
      screenshotBytes = null;
    }
  } else {
    screenshotError = 'driver.screenshotPng method is not available';
  }

  // Console / page error channels.
  let consoleMessages = null;
  let consoleChannelError = null;
  let consoleErrorsCounted = null;
  const consoleMessagesFn = driverObj ? safeGetProp(driverObj, 'consoleMessages') : undefined;
  if (typeof consoleMessagesFn === 'function') {
    try {
      const rawConsole = await Promise.resolve(consoleMessagesFn.call(driverObj));
      if (!Array.isArray(rawConsole)) {
        consoleChannelError = 'driver.consoleMessages() must return an array';
      } else {
        consoleErrorsCounted = countConsoleErrors(rawConsole);
        consoleMessages = rawConsole;
      }
    } catch (err) {
      consoleChannelError = `driver.consoleMessages() failed: ${errorMessage(err)}`;
    }
  }

  let pageErrors = null;
  let pageErrorsCount = null;
  let pageErrorChannelFailure = null;
  const errorsFn = driverObj ? safeGetProp(driverObj, 'errors') : undefined;
  if (typeof errorsFn === 'function') {
    try {
      const rawErrors = await Promise.resolve(errorsFn.call(driverObj));
      if (!Array.isArray(rawErrors)) {
        pageErrorChannelFailure = 'driver.errors() must return an array';
      } else {
        pageErrorsCount = rawErrors.length;
        pageErrors = rawErrors;
      }
    } catch (err) {
      pageErrorChannelFailure = `driver.errors() failed: ${errorMessage(err)}`;
    }
  }

  // Optional driver cleanup after all evidence has been collected.
  const closeFn = driverObj ? safeGetProp(driverObj, 'close') : undefined;
  if (config.closeDriver === true && typeof closeFn === 'function') {
    try {
      await Promise.resolve(closeFn.call(driverObj));
    } catch (err) {
      probeReasons.push(`driver.close() threw: ${errorMessage(err)}`);
    }
  }

  // ---- 2. zero-DOM UI gate ----
  const zeroDomReasons = [];
  const rawCanvasCount = probe ? probe.canvasCount : undefined;
  const rawVisibleNonCanvas = probe ? probe.visibleNonCanvas : undefined;
  const rawQueryLog = probe ? probe.queryLog : undefined;

  let zeroDomVerdict = { pass: false, failures: ['zero-DOM evidence unavailable: probe failed'] };
  if (probeSerializable && probe) {
    zeroDomVerdict = assertNoDomUiEvidence({
      canvasCount: rawCanvasCount,
      visibleNonCanvas: rawVisibleNonCanvas,
      queryLog: rawQueryLog,
    });
    if (rawQueryLog === undefined) {
      zeroDomReasons.push('missing queryLog evidence (fail-closed)');
    }
    if (!Number.isInteger(rawCanvasCount)) {
      zeroDomReasons.push(`canvasCount must be an integer (got ${describeValue(rawCanvasCount)})`);
    }

    const REQUIRED_ZERODOM_TOP_KEYS = [
      'canvasCount',
      'visibleNonCanvas',
      'queryLog',
      'canvasId',
      'canvasVisible',
      'visibleCanvasCount',
      'canvas',
      'canvases',
      'canvasWidth',
      'canvasHeight',
      'canvasClientWidth',
      'canvasClientHeight',
    ];
    for (const key of REQUIRED_ZERODOM_TOP_KEYS) {
      if (!own(probe, key) || probe[key] === undefined) {
        zeroDomReasons.push(`missing required zero-DOM field probe.${key} (fail-closed)`);
      }
    }

    const ZERODOM_MIRROR_KEYS = new Set([
      ...REQUIRED_ZERODOM_TOP_KEYS,
      'visibleNonCanvasCount',
      'visibleNonCanvasTruncated',
      'queryLogSource',
      'canvasRectWidth',
      'canvasRectHeight',
      'consoleErrorCount',
    ]);
    const zeroDomHasOwn = own(probe, 'zeroDom');
    const zeroDomNested = zeroDomHasOwn && isPlainObjectLike(probe.zeroDom) ? probe.zeroDom : null;
    if (zeroDomHasOwn && !zeroDomNested) {
      zeroDomReasons.push('probe.zeroDom must be a plain object when present (fail-closed)');
    } else if (zeroDomNested) {
      for (const key of Object.keys(zeroDomNested)) {
        if (!ZERODOM_MIRROR_KEYS.has(key)) continue;
        if (!own(probe, key) || probe[key] === undefined) {
          zeroDomReasons.push(`probe.zeroDom.${key} is present while top-level probe.${key} is missing (nested evidence cannot mask missing top-level evidence)`);
        } else if (!jsonValuesEqual(zeroDomNested[key], probe[key])) {
          zeroDomReasons.push(`probe.zeroDom.${key} conflicts with top-level probe.${key} (fail-closed)`);
        }
      }
    }

    const vnCount = probe.visibleNonCanvasCount;
    if (own(probe, 'visibleNonCanvasCount')) {
      if (!Number.isInteger(vnCount) || vnCount < 0) {
        zeroDomReasons.push(`visibleNonCanvasCount must be an integer >= 0 (got ${describeValue(vnCount)})`);
      } else if (vnCount > 0) {
        zeroDomReasons.push(`visibleNonCanvasCount must be 0, got ${vnCount}`);
      }
      if (Array.isArray(rawVisibleNonCanvas) && rawVisibleNonCanvas.length === 0 && vnCount !== 0) {
        zeroDomReasons.push('visibleNonCanvasCount conflicts with empty visibleNonCanvas list (fail-closed)');
      }
    }
    if (probe.visibleNonCanvasTruncated === true) {
      zeroDomReasons.push('visible non-canvas descriptor list was truncated (non-zero visible non-canvas elements)');
    }

    const isPosNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
    const expectedCanvasId = canvasId;
    const dimPairs = [
      ['width', 'canvasWidth'],
      ['height', 'canvasHeight'],
      ['clientWidth', 'canvasClientWidth'],
      ['clientHeight', 'canvasClientHeight'],
    ];

    if (!own(probe, 'canvasId') || probe.canvasId !== expectedCanvasId) {
      zeroDomReasons.push(`screen canvas id must be ${JSON.stringify(expectedCanvasId)}, got ${own(probe, 'canvasId') ? describeValue(probe.canvasId) : 'missing'}`);
    }
    if (!own(probe, 'canvasVisible') || probe.canvasVisible !== true) {
      zeroDomReasons.push(`screen canvas must be visible with canvasVisible=true (got ${describeValue(probe.canvasVisible)})`);
    }
    if (probe.visibleCanvasCount !== 1) {
      zeroDomReasons.push(`visibleCanvasCount must be 1 (got ${describeValue(probe.visibleCanvasCount)})`);
    }
    for (const [, topKey] of dimPairs) {
      if (!own(probe, topKey) || !isPosNum(probe[topKey])) {
        zeroDomReasons.push(`screen canvas ${topKey} must be present and a positive finite number, got ${describeValue(probe[topKey])}`);
      }
    }

    const probeCanvasObj = isPlainObjectLike(probe.canvas) ? probe.canvas : null;
    const canvasesArr = Array.isArray(probe.canvases) ? probe.canvases : null;
    if (!probeCanvasObj) {
      zeroDomReasons.push('canvas object evidence is required (missing or non-object probe.canvas)');
    }
    if (canvasesArr) {
      if (canvasesArr.length !== rawCanvasCount) {
        zeroDomReasons.push(`canvases list length ${canvasesArr.length} conflicts with canvasCount ${describeValue(rawCanvasCount)}`);
      }
    } else {
      zeroDomReasons.push('canvases array evidence is required (missing or non-array probe.canvases)');
    }

    const checkCanvasDescriptor = (desc, label) => {
      if (!isPlainObjectLike(desc)) {
        zeroDomReasons.push(`${label} must be a plain canvas descriptor object (got ${describeValue(desc)})`);
        return;
      }
      if (!own(desc, 'id') || desc.id !== expectedCanvasId) {
        zeroDomReasons.push(`${label}.id must be ${JSON.stringify(expectedCanvasId)}, got ${own(desc, 'id') ? describeValue(desc.id) : 'missing'}`);
      }
      if (!own(desc, 'visible') || desc.visible !== true) {
        zeroDomReasons.push(`${label}.visible must be present and true, got ${own(desc, 'visible') ? describeValue(desc.visible) : 'missing'}`);
      }
      for (const [descKey, topKey] of dimPairs) {
        const value = own(desc, descKey) ? desc[descKey] : undefined;
        if (!isPosNum(value) || value !== probe[topKey]) {
          zeroDomReasons.push(`${label}.${descKey} must be present, positive and equal to probe.${topKey} (got ${describeValue(value)} vs ${describeValue(probe[topKey])})`);
        }
      }
      if (own(desc, 'rectWidth') || own(desc, 'rectHeight')) {
        if (!isPosNum(desc.rectWidth) || !isPosNum(desc.rectHeight)) {
          zeroDomReasons.push(`${label} getBoundingClientRect size must be positive (got ${describeValue(desc.rectWidth)} x ${describeValue(desc.rectHeight)})`);
        }
      }
    };

    if (own(probe, 'canvas')) checkCanvasDescriptor(probe.canvas, 'probe.canvas');
    if (canvasesArr) {
      for (let i = 0; i < canvasesArr.length; i++) {
        checkCanvasDescriptor(canvasesArr[i], `probe.canvases[${i}]`);
      }
    }

    if (own(probe, 'canvasRectWidth') || own(probe, 'canvasRectHeight')) {
      if (!isPosNum(probe.canvasRectWidth) || !isPosNum(probe.canvasRectHeight)) {
        zeroDomReasons.push(`screen canvas getBoundingClientRect size must be positive, got ${describeValue(probe.canvasRectWidth)} x ${describeValue(probe.canvasRectHeight)}`);
      } else if (probeCanvasObj && (own(probeCanvasObj, 'rectWidth') || own(probeCanvasObj, 'rectHeight'))
        && (probeCanvasObj.rectWidth !== probe.canvasRectWidth || probeCanvasObj.rectHeight !== probe.canvasRectHeight)) {
        zeroDomReasons.push('probe.canvas rect size conflicts with top-level canvasRectWidth/canvasRectHeight');
      }
    }
  } else {
    zeroDomReasons.push('zero-DOM evidence failed serializability or shape check (fail-closed)');
  }
  const zeroDomFailures = dedupe([...zeroDomVerdict.failures, ...zeroDomReasons]);

  // ---- 3. diagnostics gate ----
  const diagnostics = probe
    ? pickOwn(probe, ['diagnostics', '__audit', 'audit', 'diagnosticsSnapshot'])
    : undefined;
  const diagnosticsReasons = [];
  let diagnosticsCheck = { ok: false, pass: false, errors: [] };
  if (probe && probe.diagnosticsPresent === false) {
    diagnosticsReasons.push(`window.${AUDIT_GLOBAL_NAME} is not defined on page`);
  }
  if (probe && probe.diagnosticsSerializable === false) {
    diagnosticsReasons.push(`window.${AUDIT_GLOBAL_NAME} is not JSON-serializable: ${probe.diagnosticsError || 'serialization failed'}`);
  }
  if (!probeSerializable || !probe || diagnostics === undefined || diagnostics === null) {
    diagnosticsReasons.push(`missing window.${AUDIT_GLOBAL_NAME} diagnostics snapshot (fail-closed)`);
  } else {
    diagnosticsCheck = checkDiagnosticsSnapshot(diagnostics, {
      requireRenderedRuns: config.requireRenderedRuns !== false,
    });
    const baseContract = validateDiagnosticsSnapshot(diagnostics);
    diagnosticsReasons.push(...baseContract.errors);
    diagnosticsReasons.push(...diagnosticsCheck.errors);
    if (diagnostics.engine !== AUDIT_ENGINE_TAG) {
      diagnosticsReasons.push(`engine tag must be ${JSON.stringify(AUDIT_ENGINE_TAG)}, got ${describeValue(diagnostics.engine)}`);
    }
    if (config.requireReady !== false && diagnostics.ready !== true) {
      diagnosticsReasons.push('ready must be true (config.requireReady !== false)');
    }
    if (config.minFrameCount !== undefined) {
      if (!Number.isInteger(config.minFrameCount) || config.minFrameCount < 0) {
        diagnosticsReasons.push('config.minFrameCount must be an integer >= 0');
      } else if (!(diagnostics.frameCount >= config.minFrameCount)) {
        diagnosticsReasons.push(`frameCount ${diagnostics.frameCount} is below config.minFrameCount ${config.minFrameCount}`);
      }
    }
    const diagSerial = inspectSerializable(diagnostics, 'diagnostics');
    if (!diagSerial.ok) diagnosticsReasons.push(...diagSerial.errors);
  }

  // ---- 4. render-runs gate ----
  const renderedRunsInput = isPlainObjectLike(diagnostics)
    ? (own(diagnostics, 'renderedRuns') ? diagnostics.renderedRuns : probe?.renderedRuns)
    : (probe ? probe.renderedRuns : undefined);
  let renderRunResult = { pass: false, reasons: ['diagnostics snapshot missing; cannot validate renderedRuns'], instanceCount: 0 };
  if (renderedRunsInput !== undefined || isPlainObjectLike(diagnostics)) {
    const runsSerial = inspectSerializable(renderedRunsInput, 'renderedRuns');
    renderRunResult = evaluateRenderRunGate(
      { renderedRuns: runsSerial.ok ? renderedRunsInput : undefined },
      { requireRenderedRuns: config.requireRenderedRuns !== false },
    );
    if (!runsSerial.ok) {
      renderRunResult = { ...renderRunResult, pass: false, reasons: [...renderRunResult.reasons, ...runsSerial.errors] };
    }
  }

  // ---- 5. recall gate ----
  const inputExpectedRuns = safeGetProp(input, 'expectedRuns');
  const expectedRuns = inputExpectedRuns !== undefined
    ? inputExpectedRuns
    : (config.expectedRuns !== undefined ? config.expectedRuns : config.expected);
  const recallConfigErrors = [];
  const recallThresholds = extractRecallThresholds(config, recallConfigErrors);
  let recallGate;
  let recallMetrics = null;
  if (expectedRuns === undefined || expectedRuns === null) {
    if (config.requireRecall === true || recallConfigErrors.length > 0 || Object.keys(recallThresholds).length > 0) {
      recallGate = makeGate('recall', false, [
        ...recallConfigErrors,
        ...(!recallConfigErrors.length ? ['recall thresholds configured but expectedRuns were not provided (fail-closed)'] : []),
        ...(config.requireRecall === true ? ['recall gate required (requireRecall=true) but expectedRuns were not provided'] : []),
      ]);
    } else {
      recallGate = makeGate('recall', true, ['recall gate skipped: no expectedRuns configured'], 'skipped');
    }
  } else {
    const runsForRecall = Array.isArray(renderedRunsInput) ? renderedRunsInput : undefined;
    let recallResult;
    if (!runsForRecall) {
      recallResult = { pass: false, reasons: ['recall gate requires renderedRuns array from diagnostics snapshot'], expectedTotal: 0, renderedTotal: 0, matched: 0, recall: null, missing: [], missingCount: 0, falseExtraCount: 0 };
    } else if (recallConfigErrors.length > 0 || recallThresholds.__invalidRecallConfig === true) {
      recallResult = { pass: false, reasons: recallConfigErrors.length > 0 ? recallConfigErrors : ['invalid recall thresholds configuration'], expectedTotal: 0, renderedTotal: 0, matched: 0, recall: null, missing: [], missingCount: 0, falseExtraCount: 0 };
    } else {
      try {
        recallResult = evaluateRecallGate(expectedRuns, runsForRecall, recallThresholds);
      } catch (err) {
        recallResult = { pass: false, reasons: [`recall evaluation failed: ${errorMessage(err)}`], expectedTotal: 0, renderedTotal: 0, matched: 0, recall: null, missing: [], missingCount: 0, falseExtraCount: 0 };
      }
    }
    const recallReasons = [...recallConfigErrors, ...(Array.isArray(recallResult.reasons) ? recallResult.reasons : ['malformed recall result'])];
    if (runsForRecall && inspectSerializable(runsForRecall).ok === false) {
      recallReasons.push('renderedRuns evidence is not JSON-serializable for recall comparison');
    }
    recallGate = makeGate('recall', recallResult.pass === true && recallReasons.length === 0, recallReasons);
    recallMetrics = {
      expectedTotal: typeof recallResult.expectedTotal === 'number' ? recallResult.expectedTotal : 0,
      renderedTotal: typeof recallResult.renderedTotal === 'number' ? recallResult.renderedTotal : 0,
      matched: typeof recallResult.matched === 'number' ? recallResult.matched : 0,
      recall: typeof recallResult.recall === 'number' && Number.isFinite(recallResult.recall) ? recallResult.recall : null,
      missingCount: typeof recallResult.missingCount === 'number' ? recallResult.missingCount : 0,
      missing: Array.isArray(recallResult.missing) ? recallResult.missing.slice() : [],
      falseExtraCount: typeof recallResult.falseExtraCount === 'number' ? recallResult.falseExtraCount : 0,
    };
  }

  // ---- 6. pixel gate ----
  const topGoldenPng = safeGetProp(input, 'goldenPng');
  const goldenInput = extractGoldenInput(config, topGoldenPng ?? safeGetProp(input, 'golden'));
  const hasGolden = goldenInput !== undefined && goldenInput !== null;
  const pixelOpts = extractPixelOptions(config);
  const requirePixelGate = config.requirePixelGate === true;
  const thresholdsHasPixelKeys = own(config, 'thresholds') && isPlainObjectLike(config.thresholds)
    ? Object.keys(config.thresholds).some((k) => k !== 'recall')
    : (own(config, 'thresholds') && config.thresholds !== undefined);
  const pixelOptionsSupplied = (own(config, 'pixelThresholds') && config.pixelThresholds !== undefined)
    || thresholdsHasPixelKeys
    || (own(config, 'pixelTolerance') && config.pixelTolerance !== undefined)
    || (own(config, 'pixel') && config.pixel !== undefined && config.pixel !== null);
  const pixelConfigFailed = pixelOpts.thresholdErrors.length > 0;
  let pixelGate;
  let pixelMetrics = null;
  let screenshotMeta = {
    ok: screenshotBytes !== null && screenshotError === null,
    byteLength: screenshotBytes ? screenshotBytes.byteLength : null,
    width: null,
    height: null,
    error: screenshotError,
  };

  if (!hasGolden) {
    const pixelSkippedReasons = [...pixelOpts.thresholdErrors];
    if (requirePixelGate) {
      pixelSkippedReasons.push('pixel gate required (requirePixelGate=true) but no golden PNG configured (fail-closed)');
    } else if (pixelOptionsSupplied) {
      if (pixelConfigFailed) {
        // fall through to evaluated failure reasons below
      } else {
        pixelSkippedReasons.push('pixel thresholds configured but no golden PNG configured (pixel gate cannot run; fail-closed)');
      }
    }
    if (pixelSkippedReasons.length > 0) {
      pixelGate = makeGate('pixel', false, pixelSkippedReasons);
    } else {
      pixelGate = makeGate('pixel', true, ['pixel gate skipped: no golden PNG configured'], 'skipped');
    }
    if (screenshotBytes && screenshotBytes.byteLength > 0) {
      try {
        const decoded = decodePng(screenshotBytes);
        screenshotMeta = { ...screenshotMeta, ok: true, width: decoded.width, height: decoded.height, error: null };
      } catch (err) {
        screenshotMeta = { ...screenshotMeta, ok: false, error: `screenshot PNG decode failed: ${errorMessage(err)}` };
        if (requirePixelGate) {
          pixelGate = makeGate('pixel', false, [...pixelGate.reasons, screenshotMeta.error]);
        }
      }
    }
  } else {
    const pixelReasons = [...pixelOpts.thresholdErrors];
    if (screenshotError || !screenshotBytes) {
      pixelReasons.push(screenshotError || 'screenshotPng() did not return PNG bytes');
    } else {
      try {
        const actualDecoded = decodePng(screenshotBytes);
        screenshotMeta = { ...screenshotMeta, ok: true, width: actualDecoded.width, height: actualDecoded.height, error: null };
        let goldenDecoded;
        try {
          goldenDecoded = decodePng(goldenInput);
        } catch (err) {
          pixelReasons.push(`golden PNG decode failed: ${errorMessage(err)}`);
        }
        if (goldenDecoded) {
          if (actualDecoded.width !== goldenDecoded.width || actualDecoded.height !== goldenDecoded.height) {
            pixelReasons.push(
              `screenshot dimensions ${actualDecoded.width}x${actualDecoded.height} do not match golden ${goldenDecoded.width}x${goldenDecoded.height}`,
            );
          } else if (pixelOpts.thresholdErrors.length === 0) {
            const stats = computeDiffStats(actualDecoded, goldenDecoded, { tolerance: pixelOpts.tolerance });
            const verdict = evaluatePixelGate(stats, pixelOpts.thresholds);
            pixelReasons.push(...verdict.reasons);
            pixelMetrics = {
              width: stats.width,
              height: stats.height,
              totalPixels: stats.totalPixels,
              tolerance: stats.tolerance,
              diffPixels: stats.diffPixels,
              diffRatio: stats.diffRatio,
              maxChannelDiff: stats.maxChannelDiff,
              meanAbsDiff: stats.meanAbsDiff,
              inkMass: stats.inkMass,
              diffBoundingBox: stats.diffBoundingBox,
            };
          }
        }
      } catch (err) {
        pixelReasons.push(`screenshot PNG decode/diff failed: ${errorMessage(err)}`);
      }
    }
    if (pixelMetrics) {
      pixelMetrics.thresholds = { ...pixelOpts.thresholds };
    }
    pixelGate = makeGate('pixel', pixelReasons.length === 0, pixelReasons);
  }

  // ---- 7. frame-budget gate + stats ----
  const rawSamples = probe && own(probe, 'frameSamples') ? probe.frameSamples : null;
  const samplesPresent = rawSamples !== null && rawSamples !== undefined;
  const samplesValid = samplesPresent && Array.isArray(rawSamples) && probe.frameSamplesValid !== false;
  const frameSummary = summarizeFrameSamples(samplesPresent ? rawSamples : null);
  const frameBudgetResult = evaluateFrameBudgetGate(config.frameBudget, frameSummary, samplesValid);
  const frameBudgetGate = makeGate('frame-budget', frameBudgetResult.pass, frameBudgetResult.reasons, frameBudgetResult.status);

  // ---- 8. console gate ----
  // driver.consoleMessages() and driver.errors() are optional per driver contract;
  // when present they are checked strictly and any reported error fails closed.
  // Missing optional channels only fail when config.requireZeroConsoleErrors === true
  // explicitly, or when config.requireConsoleChannel === true.
  const consoleReasons = [];
  const requireZeroConsoleErrorsExplicit = config.requireZeroConsoleErrors === true;
  const enforceZeroConsole = config.requireZeroConsoleErrors !== false;
  const maxConsoleErrorsValid = Number.isInteger(config.maxConsoleErrors) && config.maxConsoleErrors >= 0;
  if (!enforceZeroConsole && !maxConsoleErrorsValid) {
    consoleReasons.push(`maxConsoleErrors must be a finite integer >= 0 when requireZeroConsoleErrors is false (got ${describeValue(config.maxConsoleErrors)})`);
  }
  const consoleErrorCountFromDriver = consoleErrorsCounted;
  if (consoleChannelError) consoleReasons.push(consoleChannelError);
  if (pageErrorChannelFailure) consoleReasons.push(pageErrorChannelFailure);
  if (!probeSerializable || !probe) {
    consoleReasons.push('probe evidence missing or not JSON-serializable; cannot verify probe.consoleErrorCount (fail-closed)');
  }

  const consoleCountSources = [];
  if (probe && own(probe, 'consoleErrorCount')) consoleCountSources.push(['probe.consoleErrorCount', probe.consoleErrorCount]);
  if (probe && isPlainObjectLike(probe.zeroDom) && own(probe.zeroDom, 'consoleErrorCount')) {
    consoleCountSources.push(['probe.zeroDom.consoleErrorCount', probe.zeroDom.consoleErrorCount]);
  }
  let inPageConsoleCount = null;
  for (const [label, value] of consoleCountSources) {
    if (value === null) continue;
    if (Number.isInteger(value) && value >= 0) {
      inPageConsoleCount = inPageConsoleCount === null ? value : Math.max(inPageConsoleCount, value);
    } else {
      consoleReasons.push(`${label} must be a finite integer >= 0, got ${describeValue(value)}`);
    }
  }

  const driverErrorsCount = pageErrorsCount;
  const totalConsoleErrors = (consoleErrorCountFromDriver ?? 0) + (inPageConsoleCount ?? 0);
  const hasConsoleMeasurement = consoleErrorCountFromDriver !== null || inPageConsoleCount !== null;
  if ((requireZeroConsoleErrorsExplicit || config.requireConsoleChannel === true) && !hasConsoleMeasurement) {
    consoleReasons.push('console error count unmeasured: requireZeroConsoleErrors is true and no console error channel is available (fail-closed)');
  }
  if (driverErrorsCount === null && config.requireConsoleChannel === true) {
    consoleReasons.push('driver.errors() channel missing (requireConsoleChannel=true, fail-closed)');
  }
  if (enforceZeroConsole && hasConsoleMeasurement) {
    if (totalConsoleErrors > 0) consoleReasons.push(`console error count must be 0, got ${totalConsoleErrors}`);
  } else if (!enforceZeroConsole && hasConsoleMeasurement && maxConsoleErrorsValid) {
    if (totalConsoleErrors > config.maxConsoleErrors) {
      consoleReasons.push(`console error count ${totalConsoleErrors} exceeds maxConsoleErrors ${config.maxConsoleErrors}`);
    }
  }
  if (driverErrorsCount !== null && driverErrorsCount > 0) {
    consoleReasons.push(`uncaught page errors reported by driver.errors(): ${driverErrorsCount}`);
  }

  const gates = [
    makeGate('probe', probeSerializable && probeReasons.length === 0, probeReasons),
    makeGate('zero-dom', zeroDomVerdict.pass && zeroDomFailures.length === 0, zeroDomFailures),
    makeGate('diagnostics', diagnosticsCheck.ok === true && dedupe(diagnosticsReasons).length === 0, diagnosticsReasons),
    makeGate('render-runs', renderRunResult.pass === true && renderRunResult.reasons.length === 0, renderRunResult.reasons),
    recallGate,
    pixelGate,
    frameBudgetGate,
    makeGate('console', consoleReasons.length === 0, consoleReasons),
  ];

  const ok = gates.every((g) => g.pass === true);
  const metrics = {
    canvasCount: typeof rawCanvasCount === 'number' && Number.isFinite(rawCanvasCount) ? rawCanvasCount : null,
    visibleCanvasCount: probe && typeof probe.visibleCanvasCount === 'number' ? probe.visibleCanvasCount : null,
    canvasId: probe && typeof probe.canvasId === 'string' ? probe.canvasId : null,
    visibleNonCanvasCount: probe && Number.isInteger(probe.visibleNonCanvasCount)
      ? probe.visibleNonCanvasCount
      : (Array.isArray(rawVisibleNonCanvas) ? rawVisibleNonCanvas.length : null),
    engine: isPlainObjectLike(diagnostics) && typeof diagnostics.engine === 'string' ? diagnostics.engine : null,
    ready: isPlainObjectLike(diagnostics) && typeof diagnostics.ready === 'boolean' ? diagnostics.ready : null,
    frameCount: isPlainObjectLike(diagnostics) && typeof diagnostics.frameCount === 'number' ? diagnostics.frameCount : null,
    renderedRunCount: Array.isArray(renderedRunsInput) ? renderedRunsInput.length : null,
    drawCalls: isPlainObjectLike(diagnostics) && typeof diagnostics.drawCalls === 'number' ? diagnostics.drawCalls : null,
    lastFrame: extractLastFrameMetrics(diagnostics),
    timing: extractTimingMetrics(diagnostics),
    frames: frameSummary,
    frameSamplesAvailable: samplesPresent && frameSummary.ok,
    virtualClockDrive: driveResult
      ? { ok: driveResult.ok === true, completedFrames: driveResult.completedFrames, reason: driveResult.reason ?? null }
      : null,
    pixel: pixelMetrics,
    recall: recallMetrics,
    consoleErrors: consoleMessages ? consoleErrorCountFromDriver : null,
    inPageConsoleErrors: inPageConsoleCount,
    pageErrors: driverErrorsCount,
  };

  let evidenceDiagnostics = null;
  let evidenceZeroDom = null;
  if (probe) {
    if (diagnostics !== undefined && inspectSerializable(diagnostics, 'diagnostics').ok) {
      evidenceDiagnostics = toStableJson(diagnostics);
    }
    const zeroDomEvidenceRaw = {
      canvasCount: rawCanvasCount === undefined ? null : rawCanvasCount,
      visibleNonCanvas: rawVisibleNonCanvas === undefined ? null : rawVisibleNonCanvas,
      queryLog: rawQueryLog === undefined ? null : rawQueryLog,
      visibleNonCanvasCount: probe.visibleNonCanvasCount === undefined ? null : probe.visibleNonCanvasCount,
      canvas: probe.canvas === undefined ? null : probe.canvas,
      canvases: Array.isArray(probe.canvases) ? probe.canvases : [],
      queryLogSource: typeof probe.queryLogSource === 'string' ? probe.queryLogSource : 'unknown',
    };
    if (inspectSerializable(zeroDomEvidenceRaw, 'evidence').ok) {
      evidenceZeroDom = toStableJson(zeroDomEvidenceRaw);
    }
  }

  return {
    schema: BROWSER_GATE_SCHEMA,
    ok,
    gates,
    metrics,
    evidence: {
      zeroDom: evidenceZeroDom,
      diagnostics: evidenceDiagnostics,
      screenshot: screenshotMeta,
    },
  };
}

/**
 * Exit code helper: 0 only when report.ok === true and every gate is present,
 * well-formed and pass === true (gates and report.ok are cross-checked).
 */
export function exitCodeForReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return 1;
  if (report.schema !== BROWSER_GATE_SCHEMA) return 1;
  if (report.ok !== true) return 1;
  if (report.pass !== undefined && report.pass !== true) return 1;
  if (!Array.isArray(report.gates) || report.gates.length === 0) return 1;
  const seen = new Set();
  for (const gate of report.gates) {
    if (!gate || typeof gate !== 'object' || typeof gate.id !== 'string' || gate.pass !== true) return 1;
    if (!Array.isArray(gate.reasons)) return 1;
    // Real skipped gates pass with an explanatory reason (`makeGate` dedupe
    // keeps it); a gate marked evaluated (or carrying no status) must carry
    // an empty reason list to be green. Forged greens that flip `pass`
    // while leaving reasons/status behind are refused.
    if (gate.status === 'skipped') {
      if (gate.reasons.length === 0) return 1;
    } else if (gate.reasons.length > 0) {
      return 1;
    }
    if (gate.status !== undefined && gate.status !== 'evaluated' && gate.status !== 'skipped') return 1;
    if (seen.has(gate.id)) return 1;
    seen.add(gate.id);
    if (!BROWSER_GATE_IDS.includes(gate.id)) return 1;
  }
  for (const id of BROWSER_GATE_IDS) {
    if (!seen.has(id)) return 1;
  }
  return 0;
}

export function assertBrowserGate(report) {
  if (exitCodeForReport(report) === 0) return report;
  const failed = report && Array.isArray(report.gates)
    ? report.gates.filter((g) => !g || g.pass !== true)
    : [];
  const detail = failed.length > 0
    ? failed.map((g) => `${g && g.id ? g.id : '<malformed>'}: ${g && Array.isArray(g.reasons) ? g.reasons.join('; ') : 'not passed'}`).join(' | ')
    : 'report.ok is not true or gates are missing/inconsistent';
  throw new BrowserGateError(`AIR1 browser gate failed: ${detail}`, report);
}

function adaptConsoleReader(adapter) {
  if (typeof adapter.consoleMessages === 'function') return () => adapter.consoleMessages.call(adapter);
  if (Array.isArray(adapter.consoleMessages)) return () => adapter.consoleMessages.slice();
  if (typeof adapter.consoleErrors === 'function') {
    return async () => {
      const errs = await adapter.consoleErrors.call(adapter);
      if (!Array.isArray(errs)) return errs;
      return errs.map((e) => ({ type: 'error', text: String(e && e.text ? e.text : e) }));
    };
  }
  return undefined;
}

function adaptErrorReader(adapter) {
  if (typeof adapter.errors === 'function') return () => adapter.errors.call(adapter);
  if (Array.isArray(adapter.errors)) return () => adapter.errors.slice();
  if (typeof adapter.pageErrors === 'function') return () => adapter.pageErrors.call(adapter);
  if (Array.isArray(adapter.pageErrors)) return () => adapter.pageErrors.slice();
  return undefined;
}

/**
 * Adapts a generic `{ evaluate, screenshot, consoleMessages, errors, close }`
 * page adapter into the driver's named methods. `screenshot` results may be
 * Uint8Array/Buffer/ArrayBuffer or base64 strings. No external imports.
 */
export function createDriverFromAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('createDriverFromAdapter expects an adapter object');
  }
  if (typeof adapter.evaluate !== 'function') {
    throw new TypeError('adapter.evaluate must be a function');
  }
  const screenshotFn = typeof adapter.screenshot === 'function'
    ? adapter.screenshot
    : (typeof adapter.screenshotPng === 'function' ? adapter.screenshotPng : null);
  const driver = {
    evaluate: (fnOrScript) => adapter.evaluate.call(adapter, fnOrScript),
  };
  if (screenshotFn) {
    driver.screenshotPng = async () => {
      const out = await screenshotFn.call(adapter);
      if (typeof out === 'string') {
        return decodeBase64ToBytes(out.replace(/^data:image\/png;base64,/i, ''));
      }
      if (out && typeof out.data === 'string' && out.encoding === 'base64') {
        return decodeBase64ToBytes(out.data);
      }
      if (out && typeof out === 'object' && out.png !== undefined) return toUint8Bytes(out.png, 'adapter.screenshot().png');
      return toUint8Bytes(out, 'adapter.screenshot() result');
    };
  }
  const consoleReader = adaptConsoleReader(adapter);
  if (consoleReader) driver.consoleMessages = () => Promise.resolve(consoleReader());
  const errorReader = adaptErrorReader(adapter);
  if (errorReader) driver.errors = () => Promise.resolve(errorReader());
  if (typeof adapter.close === 'function') {
    driver.close = () => Promise.resolve(adapter.close.call(adapter));
  }
  return driver;
}
