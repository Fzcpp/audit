// Own Rust layout kernel bridge for mountIR (pure ESM, browser-safe: no node: imports, no fs, no DOM).
// Wraps kernel/session.mjs createAuditKernelSession(wasmBytesOrExports) and maps component/AIR1 layout
// trees (containers + text slots) into M71 mountTree / updateDelta descriptors and maps boxesSoA back
// to component/node rects. Optional baseline LK2 session comparison goes through injected session.

import {
  createAuditKernelSession,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
} from '../../kernel/session.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { LK2_OPCODES } from '../../src/ir/lk2-patch.mjs';
import { decodeAir1WithM27 } from './air1-loader-adapter.mjs';
import {
  buildTextBundleFromShaped,
  createTextMeasurementProvider,
  parsePx,
  resolveLineHeightPx,
} from './font-metrics-provider.mjs';

export const DEFAULT_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 1 });
export const DEFAULT_TOLERANCE_PX = 0.05;

const NON_LAYOUT_STYLE_KEYS = new Set([
  'opacity', 'visibility', 'zIndex', 'color', 'background', 'backgroundColor',
  'borderColor', 'borderRadius', 'boxShadow', 'transform', 'pointerEvents',
]);

const UNITLESS_STYLE_KEYS = new Set([
  'flexGrow', 'flexShrink', 'order', 'columnCount', 'aspectRatio', 'webkitLineClamp',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function round6Ms(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0;
}

function perfNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** M270: empty sub-segment record; every field stays finite >= 0 even when a segment is skipped. */
export function emptyBridgeLayoutFullSegments() {
  return {
    totalMs: 0,
    toLayoutModelMs: 0,
    describeMs: 0,
    mountTreeMs: 0,
    buildModelMs: 0,
    runCanonicalFullMs: 0,
    buildFullRecordsMs: 0,
    writeStyleBufferMs: 0,
    writeBuffersToWasmMs: 0,
    auditStepMs: 0,
    commitMs: 0,
    sessionOtherMs: 0,
    wrapMs: 0,
    cloneMs: 0,
  };
}

/** M270: estimate of performance.now() call overhead (ms per call), measured once per process. */
let _perfNowOverheadMsPerCall = null;
export function estimatePerfNowOverheadMsPerCall() {
  if (_perfNowOverheadMsPerCall !== null) return _perfNowOverheadMsPerCall;
  const n = 2000;
  const t0 = perfNow();
  for (let i = 0; i < n; i += 1) perfNow();
  const dt = perfNow() - t0;
  _perfNowOverheadMsPerCall = Number.isFinite(dt) && dt > 0 ? dt / n : 0;
  return _perfNowOverheadMsPerCall;
}

/**
 * M270: time one kernel/session sub-segment without changing behaviour. The wrapped
 * session sub-functions already exist in kernel/session.mjs (out of scope); bridge
 * re-binds them here per-call only to read boundaries, restoring the originals in
 * `finally` so nested/re-entrant calls and error paths keep identical behaviour.
 * A segment whose wrapped function is missing on a foreign session stays 0 (never the whole
 * fn() wall time). `sessionOtherMs` is not timed here: the bridge derives it afterwards in
 * layoutFull as a residual (see there).
 */
export function timeKernelFullSubSegments(session, fn) {
  const segments = emptyBridgeLayoutFullSegments();
  const t0 = perfNow();
  const exportsObj = session && session.exports && typeof session.exports === 'object' ? session.exports : null;
  const auditStepOrig = exportsObj && typeof exportsObj.audit_step === 'function' ? exportsObj.audit_step : null;
  const buildModelOrig = session && typeof session._buildModelFromDescriptor === 'function' ? session._buildModelFromDescriptor : null;
  const canonicalOrig = session && typeof session._runCanonicalFull === 'function' ? session._runCanonicalFull : null;
  const buildRecordsOrig = session && typeof session._buildFullRecords === 'function' ? session._buildFullRecords : null;
  const writeStyleOrig = session && typeof session._writeStyleBuffer === 'function' ? session._writeStyleBuffer : null;
  const writeBuffersOrig = session && typeof session._writeBuffersToWasm === 'function' ? session._writeBuffersToWasm : null;
  const sessionDesc = (key) => {
    if (!session) return undefined;
    if (Object.prototype.hasOwnProperty.call(session, key)) {
      return Object.getOwnPropertyDescriptor(session, key);
    }
    return undefined;
  };
  const auditStepDesc = exportsObj ? Object.getOwnPropertyDescriptor(exportsObj, 'audit_step') : undefined;
  const buildModelDesc = buildModelOrig ? sessionDesc('_buildModelFromDescriptor') : undefined;
  const canonicalDesc = canonicalOrig ? sessionDesc('_runCanonicalFull') : undefined;
  const buildRecordsDesc = buildRecordsOrig ? sessionDesc('_buildFullRecords') : undefined;
  const writeStyleDesc = writeStyleOrig ? sessionDesc('_writeStyleBuffer') : undefined;
  const writeBuffersDesc = writeBuffersOrig ? sessionDesc('_writeBuffersToWasm') : undefined;
  const wrap = () => {
    if (buildModelOrig) {
      session._buildModelFromDescriptor = function (...args) {
        const s = perfNow();
        try { return buildModelOrig.apply(this, args); } finally { segments.buildModelMs = round6Ms(perfNow() - s); }
      };
    }
    if (canonicalOrig) {
      session._runCanonicalFull = function (...args) {
        const s = perfNow();
        try { return canonicalOrig.apply(this, args); } finally { segments.runCanonicalFullMs = round6Ms(perfNow() - s); }
      };
    }
    if (buildRecordsOrig) {
      session._buildFullRecords = function (...args) {
        const s = perfNow();
        try { return buildRecordsOrig.apply(this, args); } finally { segments.buildFullRecordsMs = round6Ms(perfNow() - s); }
      };
    }
    if (writeStyleOrig) {
      session._writeStyleBuffer = function (...args) {
        const s = perfNow();
        try { return writeStyleOrig.apply(this, args); } finally { segments.writeStyleBufferMs = round6Ms(perfNow() - s); }
      };
    }
    if (writeBuffersOrig) {
      session._writeBuffersToWasm = function (...args) {
        const s = perfNow();
        try { return writeBuffersOrig.apply(this, args); } finally { segments.writeBuffersToWasmMs = round6Ms(perfNow() - s); }
      };
    }
    if (auditStepOrig && exportsObj) {
      const origStep = auditStepOrig;
      exportsObj.audit_step = function (...args) {
        const s = perfNow();
        try { return origStep.apply(this, args); } finally { segments.auditStepMs = round6Ms(perfNow() - s); }
      };
    }
  };
  // M270-R2: restore the original property shape, not just the value. Session methods live
  // on the prototype and audit_step on the wasm exports object (read-only, non-configurable);
  // assigning back would leave a permanent own property (and throws in strict mode for
  // audit_step). Capture each descriptor before wrapping; unwrap re-defines it, or deletes
  // the shadowing own property when the original was inherited.
  const restoreOne = (obj, key, origDesc) => {
    if (!obj || !key) return;
    if (origDesc) Object.defineProperty(obj, key, origDesc);
    else delete obj[key];
  };
  const unwrap = () => {
    if (buildModelOrig) restoreOne(session, '_buildModelFromDescriptor', buildModelDesc);
    if (canonicalOrig) restoreOne(session, '_runCanonicalFull', canonicalDesc);
    if (buildRecordsOrig) restoreOne(session, '_buildFullRecords', buildRecordsDesc);
    if (writeStyleOrig) restoreOne(session, '_writeStyleBuffer', writeStyleDesc);
    if (writeBuffersOrig) restoreOne(session, '_writeBuffersToWasm', writeBuffersDesc);
    if (auditStepOrig && exportsObj) restoreOne(exportsObj, 'audit_step', auditStepDesc);
  };
  const wrapped = auditStepOrig !== null || buildModelOrig !== null || canonicalOrig !== null || buildRecordsOrig !== null || writeStyleOrig !== null || writeBuffersOrig !== null;
  if (wrapped) { try { wrap(); } catch { /* foreign session: fall through untimed */ } }
  let result;
  try {
    result = fn();
  } finally {
    if (wrapped) { try { unwrap(); } catch { /* best-effort restore */ } }
    // M270-R2: a foreign session without _runCanonicalFull keeps runCanonicalFullMs at 0
    // (it must not alias the whole fn() wall time). totalMs below still covers fn().
    if (canonicalOrig === null) segments.runCanonicalFullMs = 0;
    segments.totalMs = round6Ms(perfNow() - t0);
  }
  return { result, segments };
}

const KEBAB_TO_CAMEL_CACHE = new Map();

function kebabToCamel(name) {
  const key = typeof name === 'string' ? name : String(name);
  const cached = KEBAB_TO_CAMEL_CACHE.get(key);
  if (cached !== undefined) return cached;
  const converted = key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  if (KEBAB_TO_CAMEL_CACHE.size < 4096) KEBAB_TO_CAMEL_CACHE.set(key, converted);
  return converted;
}

function isRemSuffixed(value) {
  const len = value.length;
  return len >= 3
    && (value.charCodeAt(len - 3) | 32) === 114
    && (value.charCodeAt(len - 2) | 32) === 101
    && (value.charCodeAt(len - 1) | 32) === 109;
}

function splitCssTokens(value) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(value)) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (/\s/.test(ch) && depth === 0) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function formatBoxShorthandToken(value, longhandKey) {
  if (typeof value === 'number') return formatKernelStyleValue(longhandKey, value);
  const s = String(value);
  return /^-?\d+(\.\d+)?$/.test(s) ? `${s}px` : s;
}

function expandBoxShorthand(prefix, suffix, rawValue, out) {
  const parts = splitCssTokens(rawValue);
  if (parts.length === 0) return;
  const top = parts[0];
  const right = parts.length >= 2 ? parts[1] : top;
  const bottom = parts.length >= 3 ? parts[2] : top;
  const left = parts.length >= 4 ? parts[3] : right;
  const topKey = `${prefix}Top${suffix}`;
  const rightKey = `${prefix}Right${suffix}`;
  const bottomKey = `${prefix}Bottom${suffix}`;
  const leftKey = `${prefix}Left${suffix}`;
  out[topKey] = formatBoxShorthandToken(top, topKey);
  out[rightKey] = formatBoxShorthandToken(right, rightKey);
  out[bottomKey] = formatBoxShorthandToken(bottom, bottomKey);
  out[leftKey] = formatBoxShorthandToken(left, leftKey);
}

function formatKernelStyleValue(key, value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    if (UNITLESS_STYLE_KEYS.has(key)) return String(value);
    if (key === 'lineHeight') return value >= 4 ? `${value}px` : String(value);
    if (key === 'aspectRatio') return String(value);
    return `${value}px`;
  }
  return String(value);
}

/**
 * Normalize CSS / prototype style object to the longhand camelCase computed-style shape
 * read by the Rust kernel (paddingTop, marginLeft, rowGap/columnGap, ...).
 */
export function normalizeKernelStyle(input, rootPx = 16) {
  const out = {};
  if (!isPlainObject(input)) return out;
  const keys = Object.keys(input);
  for (let ki = 0; ki < keys.length; ki += 1) {
    const rawKey = keys[ki];
    const rawVal = input[rawKey];
    if (rawVal === undefined) continue;
    let key = rawKey;
    const firstCode = rawKey.charCodeAt(0);
    if (firstCode === 45) {
      if (rawKey.charCodeAt(1) === 45) continue;
      if (rawKey.indexOf('-') !== -1) key = kebabToCamel(rawKey);
    } else if (rawKey.indexOf('-') !== -1) {
      key = kebabToCamel(rawKey);
    }
    if (NON_LAYOUT_STYLE_KEYS.has(key)) continue;
    if (key === 'padding' || key === 'paddingBlock') {
      expandBoxShorthand('padding', '', rawVal, out);
      continue;
    }
    if (key === 'margin') {
      expandBoxShorthand('margin', '', rawVal, out);
      continue;
    }
    if (key === 'borderWidth') {
      expandBoxShorthand('border', 'Width', rawVal, out);
      continue;
    }
    if (key === 'gap') {
      const parts = splitCssTokens(rawVal);
      const row = parts[0] !== undefined ? parts[0] : 0;
      const col = parts[1] !== undefined ? parts[1] : row;
      out.rowGap = formatKernelStyleValue('rowGap', row);
      out.columnGap = formatKernelStyleValue('columnGap', col);
      continue;
    }
    if (key === 'flex') {
      const parts = splitCssTokens(rawVal);
      if (parts.length >= 1) out.flexGrow = parts[0];
      if (parts.length >= 2) out.flexShrink = parts[1];
      if (parts.length >= 3) out.flexBasis = parts[2];
      continue;
    }
    if (typeof rawVal === 'string') {
      if (isRemSuffixed(rawVal)) {
        const lower = rawVal.toLowerCase();
        const n = Number.parseFloat(lower.slice(0, -3));
        out[key] = Number.isFinite(n) ? `${n * rootPx}px` : rawVal;
        continue;
      }
      out[key] = rawVal;
      continue;
    }
    const formatted = formatKernelStyleValue(key, rawVal);
    if (typeof formatted === 'string' && isRemSuffixed(formatted)) {
      const lower = formatted.toLowerCase();
      const n = Number.parseFloat(lower.slice(0, -3));
      if (Number.isFinite(n)) {
        out[key] = `${n * rootPx}px`;
        continue;
      }
    }
    if (formatted !== undefined) out[key] = formatted;
  }
  return out;
}

function buildSyntheticFontMetricsForStyle(style) {
  const fontSize = parsePx(style.fontSize, 16);
  const lh = resolveLineHeightPx(style.lineHeight, fontSize, null);
  const ascent = Math.fround(lh * 0.8);
  return {
    ascent,
    descent: Math.fround(Math.max(0, lh - ascent)),
    strutAscent: Math.fround(lh * 0.8),
    normalLineHeight: Math.fround(lh),
    lineAscent: Math.fround(lh * 0.8),
    lineBoxHeight: Math.fround(lh),
    primaryNormalLineHeight: Math.fround(lh),
    primaryLineAscent: Math.fround(lh * 0.8),
  };
}

function makeTextBundleForNodeInner(node, style, textProvider, options) {
  if (node.textBundle) return node.textBundle;
  const text = node.text !== undefined && node.text !== null ? String(node.text) : '';
  const fontSize = parsePx(style.fontSize, node.fontSize || 16);
  const lineHeight = style.lineHeight !== undefined ? style.lineHeight : node.lineHeight;
  const letterSpacing = style.letterSpacing !== undefined ? style.letterSpacing : 0;
  if (!text) return undefined;
  if (node.advances) {
    const rawAdvances = node.advances;
    let advances;
    let width = 0;
    if (typeof rawAdvances.length === 'number') {
      advances = new Array(rawAdvances.length);
      for (let i = 0; i < rawAdvances.length; i += 1) {
        const v = Number(rawAdvances[i]);
        advances[i] = v;
        width += v;
      }
    } else {
      advances = Array.from(rawAdvances, (v) => Number(v));
      for (let i = 0; i < advances.length; i += 1) width += advances[i];
    }
    width = Math.fround(width);
    const lh = resolveLineHeightPx(lineHeight, fontSize, fontSize * 1.2);
    const fm = buildSyntheticFontMetricsForStyle({ fontSize, lineHeight: lh });
    const tm = {
      width, ascent: fm.ascent, descent: fm.descent, normalLineHeight: fm.normalLineHeight,
      xHeight: Math.fround(fontSize * 0.5), strutAscent: fm.strutAscent, lineAscent: fm.lineAscent, lineBoxHeight: fm.lineBoxHeight,
    };
    return buildTextBundleFromShaped({ text, advances, fontMetrics: fm, textMetrics: tm }, options.metricsRev || 1);
  }
  if (textProvider && typeof textProvider.textBundle === 'function') {
    return textProvider.textBundle(text, { fontSize, lineHeight, letterSpacing });
  }
  return undefined;
}

// M320 cold path: mount-scoped memo for provider-shaped text bundles.
// layoutFull builds the model (buildLayoutModel visit shapes every text node)
// and then describes it (modelToMountDescriptor re-shapes any node that still
// lacks a bundle). Distinct nodes very often carry the same (text, fontSize,
// lineHeight, letterSpacing) shape input -- the deck scene emits 38 text
// nodes but only 11 distinct bundles -- so shaping each one through the
// FontShaper wasm twice over is pure duplicate work. The memo keys on the
// exact shape input (String(text) + parsePx results), so a hit returns the
// byte-identical bundle the provider would produce for that node; nodes with
// explicit textBundle/advances never enter the provider path and are
// unaffected. Lifecycle: each buildLayoutModel call creates its own memo and
// attaches it to the returned model in a WeakMap; modelToMountDescriptor
// reuses it only when the textProvider identity matches the one the model was
// built with, otherwise it shapes with a fresh per-call memo. Nothing is
// module-global or shared across providers/models/mounts, and errors are never
// cached: a throwing shapeText propagates first and stores nothing.
const SHAPED_BUNDLE_MEMO_MAX = 512;

function shapedBundleMemoKey(node, style) {
  const text = node.text !== undefined && node.text !== null ? String(node.text) : '';
  if (!text) return null;
  if (node.textBundle) return null;
  if (node.advances) return null;
  const fontSize = parsePx(style.fontSize, node.fontSize || 16);
  const lineHeight = style.lineHeight !== undefined ? style.lineHeight : node.lineHeight;
  const letterSpacing = style.letterSpacing !== undefined ? style.letterSpacing : 0;
  const lhKey = lineHeight === undefined || lineHeight === null ? '' : String(lineHeight);
  const lsKey = letterSpacing === undefined || letterSpacing === null ? '' : String(letterSpacing);
  return fontSize + '|' + lhKey + '|' + lsKey + '|' + text;
}

function memoizeShapedBundle(memo, key, make) {
  if (key === null || memo === null) return make();
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const bundle = make();
  if (bundle !== undefined && memo.size < SHAPED_BUNDLE_MEMO_MAX) memo.set(key, bundle);
  return bundle;
}

// model -> { provider, memo }. A model's memo is valid only for the provider
// the model was built with; any other provider gets a fresh per-call memo.
const _modelShapedBundleMemos = new WeakMap();

function shapedBundleMemoForModel(model, provider) {
  const entry = model !== null && typeof model === 'object' ? _modelShapedBundleMemos.get(model) : undefined;
  if (entry !== undefined && entry.provider === provider) return entry.memo;
  return new Map();
}

export function makeTextBundleForNode(node, style, textProvider, options = {}) {
  return makeTextBundleForNodeInner(node, style, textProvider, options);
}

/**
 * Extracts a canonical internal tree model from:
 *   - array of layout nodes: [{ key|id, parentKey|parentId, tag, style|computedStyle, text, advances, textBundle, children? }]
 *   - { nodes: [...], viewport } descriptor
 *   - component mount items: [{ key, template, templateId, x, y, slots, ... }] + options.resolveComponentNodes(item) OR compiled template map
 *   - AIR1 bundle + instances via options.air1Adapter / options.bundle
 */
export function buildLayoutModel(input, options = {}) {
  if (input === undefined || input === null) throw new TypeError('buildLayoutModel: tree/components input is required');
  if (input.byKey instanceof Map && Array.isArray(input.nodes)) return input;
  const viewport = options.viewport || (isPlainObject(input) && input.viewport) || DEFAULT_VIEWPORT;
  const rawNodes = Array.isArray(input)
    ? input
    : Array.isArray(input.nodes)
      ? input.nodes
      : Array.isArray(input.components)
        ? input.components
        : (isPlainObject(input) && input.key ? [input] : null);
  if (!rawNodes) throw new TypeError('buildLayoutModel: expected array of nodes or { nodes: [...] }');

  const componentItems = rawNodes.length > 0 && rawNodes.every((n) => n && typeof n === 'object' && (n.template || n.templateName) && n.compiled === undefined && !n.tag && !n.style && !n.children);
  if (componentItems && options.expandComponents) {
    return options.expandComponents(rawNodes, viewport);
  }

  const nodes = [];
  const byKey = new Map();
  // M305 cold-path: hoist the per-node text provider / rootPx reads out of the
  // recursive visit closure (identical values, one fewer closure capture and
  // property lookup per node). visit() itself is unchanged.
  const textProvider = options.textProvider;
  const rootPx = options.rootPx || 16;
  // M320: this build's shape memo; attached to the returned model so a
  // following modelToMountDescriptor with the same provider can reuse it.
  const shapeMemo = new Map();
  const visit = (raw, parentKey, orderHint) => {
    if (!isPlainObject(raw)) throw new TypeError('layout node must be a plain object');
    const key = raw.key !== undefined ? raw.key : (raw.nodeKey !== undefined ? raw.nodeKey : raw.id);
    if (key === undefined || key === null) throw new TypeError('layout node requires key or id');
    if (byKey.has(key)) return byKey.get(key);
    const parentRaw = raw.parentKey !== undefined ? raw.parentKey
      : (raw.parentId !== undefined ? raw.parentId : (raw.parent !== undefined ? raw.parent : parentKey));
    const pk = parentRaw === undefined || parentRaw === -1 ? null : parentRaw;
    const styleRaw = raw.style || raw.computedStyle || raw.layoutStyle || {};
    const style = normalizeKernelStyle(styleRaw, rootPx);
    const tag = String(raw.tag || (raw.kind === 'text' ? 'span' : 'div'));
    const entry = {
      key,
      parentKey: pk,
      order: raw.order !== undefined ? Number(raw.order) : orderHint,
      tag,
      style,
      text: raw.text !== undefined ? raw.text : undefined,
      advances: raw.advances,
      textBundle: raw.textBundle || (raw.bundle ? raw.bundle : undefined),
      fontMetrics: raw.fontMetrics,
      textMetrics: raw.textMetrics,
      intrinsic: raw.intrinsic || null,
      meta: raw.meta || null,
      children: [],
    };
    if (raw.text !== undefined && !entry.textBundle) {
      const memoKey = shapedBundleMemoKey(entry, style);
      const tb = memoKey === null
        ? makeTextBundleForNode(entry, style, textProvider)
        : memoizeShapedBundle(shapeMemo, memoKey, () => makeTextBundleForNode(entry, style, textProvider));
      if (tb) entry.textBundle = tb;
    }
    byKey.set(key, entry);
    nodes.push(entry);
    const kids = Array.isArray(raw.children) ? raw.children : [];
    for (let i = 0; i < kids.length; i += 1) visit(kids[i], key, i);
    return entry;
  };

  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i];
    const explicitParent = raw && (raw.parentKey !== undefined || raw.parentId !== undefined || raw.parent !== undefined);
    visit(raw, explicitParent ? undefined : null, i);
  }

  const roots = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if (n.parentKey === null || n.parentKey === undefined || !byKey.has(n.parentKey) || n.parentKey === n.key) {
      n.parentKey = null;
      roots.push(n);
    } else {
      byKey.get(n.parentKey).children.push(n);
    }
  }
  const model = { viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr === undefined ? 1 : viewport.dpr }, nodes, roots, byKey };
  _modelShapedBundleMemos.set(model, { provider: textProvider, memo: shapeMemo });
  return model;
}

export function modelToMountDescriptor(model, textProvider) {
  const shapeMemo = shapedBundleMemoForModel(model, textProvider);
  const siblingIndexByParent = new Map();
  const modelNodes = model.nodes;
  const modelByKey = model.byKey;
  const indexSiblings = (parentKey, list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    let byKey = siblingIndexByParent.get(parentKey);
    if (!byKey) { byKey = new Map(); siblingIndexByParent.set(parentKey, byKey); }
    for (let i = 0; i < list.length; i += 1) {
      const child = list[i];
      if (!child || child.key === undefined) continue;
      if (!byKey.has(child.key)) byKey.set(child.key, i);
    }
  };
  indexSiblings(null, model.roots);
  if (Array.isArray(modelNodes)) {
    for (let i = 0; i < modelNodes.length; i += 1) {
      const n = modelNodes[i];
      if (n && Array.isArray(n.children) && n.children.length > 0) indexSiblings(n.key, n.children);
    }
  }
  const nodes = new Array(modelNodes.length);
  for (let idx = 0; idx < modelNodes.length; idx += 1) {
    const n = modelNodes[idx];
    let siblingIndex = -1;
    if (modelByKey && modelByKey.has(n.key)) {
      const parentKey = n.parentKey === null || n.parentKey === undefined ? null : n.parentKey;
      const effectiveParent = parentKey !== null && !modelByKey.has(parentKey) ? null : parentKey;
      const byKey = siblingIndexByParent.get(effectiveParent);
      if (byKey) siblingIndex = byKey.has(n.key) ? byKey.get(n.key) : -1;
    }
    const out = {
      key: n.key,
      parentKey: n.parentKey === undefined ? null : n.parentKey,
      order: siblingIndex >= 0 ? siblingIndex : (n.order !== undefined ? n.order : idx),
      tag: n.tag || 'div',
      style: n.style || {},
    };
    // M305 R3: lazy String() conversion. Reading/converting n.text must only
    // happen when there is no usable bundle, matching the pre-M305
    // short-circuit (a bundled node never touches a poisoned text accessor).
    // Null text still routes as String(null) === 'null' when reached here.
    let textStr;
    let tb = n.textBundle;
    if (!tb && n.text !== undefined) {
      textStr = String(n.text);
      if (textStr.length > 0) {
        const memoKey = shapedBundleMemoKey(n, n.style || {});
        tb = memoKey === null
          ? makeTextBundleForNodeInner(n, n.style || {}, textProvider, emptyTextBundleOptions())
          : memoizeShapedBundle(shapeMemo, memoKey, () => makeTextBundleForNodeInner(n, n.style || {}, textProvider, emptyTextBundleOptions()));
      }
    }
    if (tb) out.textBundle = tb;
    else if (textStr !== undefined) out.text = textStr;
    if (n.advances && !out.textBundle) out.advances = n.advances;
    if (n.intrinsic) out.intrinsic = n.intrinsic;
    nodes[idx] = out;
  }
  return { viewport: { ...model.viewport }, nodes };
}

let _emptyTextBundleOptions = null;
function emptyTextBundleOptions() {
  if (_emptyTextBundleOptions === null) {
    _emptyTextBundleOptions = Object.freeze({});
  }
  return _emptyTextBundleOptions;
}

function findKeyInSoa(soa, key) {
  if (!soa || !soa.nodeKeys) return -1;
  const idx = soa.nodeKeys.indexOf(key);
  if (idx >= 0) return idx;
  return soa.nodeKeys.findIndex((k) => String(k) === String(key));
}

export function soaToRectMap(soa, boxCount) {
  const map = new Map();
  if (!soa) return map;
  const count = boxCount !== undefined ? boxCount : soa.boxCount;
  const nodeKeys = soa.nodeKeys;
  const xs = soa.x;
  const ys = soa.y;
  const ws = soa.w;
  const hs = soa.h;
  const contentXs = soa.contentX;
  const contentYs = soa.contentY;
  const contentWs = soa.contentW;
  const contentHs = soa.contentH;
  const lineCounts = soa.lineCount;
  const flagsArr = soa.flags;
  for (let i = 0; i < count; i += 1) {
    const key = nodeKeys[i];
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    const w = Number(ws[i]);
    const h = Number(hs[i]);
    const contentX = Number(contentXs ? contentXs[i] : x);
    const contentY = Number(contentYs ? contentYs[i] : y);
    const contentW = Number(contentWs ? contentWs[i] : w);
    const contentH = Number(contentHs ? contentHs[i] : h);
    map.set(key, {
      key,
      x,
      y,
      w,
      h,
      contentX,
      contentY,
      contentW,
      contentH,
      lineCount: lineCounts ? Number(lineCounts[i]) : 0,
      flags: flagsArr ? Number(flagsArr[i]) : 0,
      rect: [x, y, w, h],
      contentRect: [contentX, contentY, contentW, contentH],
    });
  }
  return map;
}

export function compareRectMaps(mapA, mapB, tolerancePx = DEFAULT_TOLERANCE_PX, mode = 'rect') {
  const pickRect = (v) => (mode === 'content' ? v.contentRect : (Array.isArray(v) ? v : v.rect));
  const diffs = [];
  let maxAbsDiffPx = 0;
  let comparedBoxes = 0;
  let missingInB = 0;
  let extraInB = 0;
  for (const [key, a] of mapA) {
    const b = mapB.get(key);
    if (!b) { missingInB += 1; diffs.push({ key, missingInB: true }); continue; }
    comparedBoxes += 1;
    const ra = pickRect(a);
    const rb = pickRect(b);
    for (let i = 0; i < 4; i += 1) {
      const d = Math.abs(Number(ra[i]) - Number(rb[i]));
      if (d > maxAbsDiffPx) maxAbsDiffPx = d;
      if (d > tolerancePx) diffs.push({ key, field: i, a: ra[i], b: rb[i], diff: d });
    }
  }
  for (const key of mapB.keys()) {
    if (!mapA.has(key)) { extraInB += 1; diffs.push({ key, extraInB: true }); }
  }
  return {
    ok: missingInB === 0 && extraInB === 0 && maxAbsDiffPx <= tolerancePx,
    maxAbsDiffPx,
    comparedBoxes,
    missingInB,
    extraInB,
    tolerancePx,
    diffs: diffs.slice(0, 20),
  };
}

function cloneTextBundle(bundle) {
  if (!bundle) return undefined;
  return {
    ...bundle,
    inline: bundle.inline ? bundle.inline.map((e) => ({ ...e, advances: e.advances ? e.advances.slice() : e.advances })) : null,
  };
}

function cloneModel(model) {
  const byKey = new Map();
  const nodes = [];
  const cloneNode = (n) => {
    const c = {
      ...n,
      style: { ...n.style },
      children: [],
      textBundle: cloneTextBundle(n.textBundle),
    };
    byKey.set(c.key, c);
    nodes.push(c);
    return c;
  };
  const visit = (n) => {
    const c = cloneNode(n);
    const kids = n.children || [];
    for (let i = 0; i < kids.length; i += 1) c.children.push(visit(kids[i]));
    return c;
  };
  const modelRoots = model.roots || [];
  const roots = new Array(modelRoots.length);
  for (let i = 0; i < modelRoots.length; i += 1) roots[i] = visit(modelRoots[i]);
  return { viewport: { ...model.viewport }, nodes, roots, byKey };
}

function cloneModelNodeForWrite(n) {
  return {
    ...n,
    style: { ...n.style },
    textBundle: cloneTextBundle(n.textBundle),
  };
}

function applyPatchToLocalModel(model, patch, textProvider) {
  const activeTextProvider = textProvider || model.textProvider;
  const next = {
    viewport: { ...model.viewport },
    nodes: Array.isArray(model.nodes) ? model.nodes.slice() : [],
    roots: Array.isArray(model.roots) ? model.roots.slice() : [],
    byKey: new Map(model.byKey),
    textProvider: activeTextProvider,
  };
  if (patch.viewport) {
    next.viewport = { ...next.viewport, ...patch.viewport };
  } else if (patch.width !== undefined || patch.height !== undefined) {
    next.viewport = {
      width: patch.width !== undefined ? patch.width : next.viewport.width,
      height: patch.height !== undefined ? patch.height : next.viewport.height,
      dpr: patch.dpr !== undefined ? patch.dpr : next.viewport.dpr,
    };
  }

  const ownedNodes = new Set();
  const ownedChildren = new Set();

  const cowNode = (key) => {
    const cur = next.byKey.get(key);
    if (!cur || ownedNodes.has(cur)) return cur;
    const clone = cloneModelNodeForWrite(cur);
    ownedNodes.add(clone);
    next.byKey.set(key, clone);
    const ni = next.nodes.indexOf(cur);
    if (ni >= 0) next.nodes[ni] = clone;
    const pk = clone.parentKey;
    if (pk === null || pk === undefined || !next.byKey.has(pk)) {
      const ri = next.roots.indexOf(cur);
      if (ri >= 0) next.roots[ri] = clone;
    } else {
      const siblings = mutableChildren(pk);
      const si = siblings.indexOf(cur);
      if (si >= 0) siblings[si] = clone;
    }
    return clone;
  };

  const mutableChildren = (parentKey) => {
    const parent = cowNode(parentKey);
    if (!parent) throw new TypeError(`layoutDelta: parent node '${String(parentKey)}' not found`);
    if (!ownedChildren.has(parent)) {
      parent.children = parent.children.slice();
      ownedChildren.add(parent);
    }
    return parent.children;
  };

  const detach = (node) => {
    const pk = node.parentKey;
    const siblings = pk !== null && pk !== undefined && next.byKey.has(pk) ? mutableChildren(pk) : next.roots;
    const idx = siblings.indexOf(node);
    if (idx >= 0) siblings.splice(idx, 1);
  };

  const removeKey = (key) => {
    const n = next.byKey.get(key);
    if (!n) return;
    detach(n);
    const stack = [n];
    while (stack.length) {
      const cur = stack.pop();
      const current = next.byKey.get(cur.key) || cur;
      next.byKey.delete(current.key);
      const ni = next.nodes.indexOf(current);
      if (ni >= 0) next.nodes.splice(ni, 1);
      for (const k of current.children) stack.push(k);
    }
  };

  const renumber = (listSnapshot) => {
    for (let i = 0; i < listSnapshot.length; i += 1) {
      const cur = next.byKey.get(listSnapshot[i].key);
      if (!cur || cur.order === i) continue;
      cowNode(cur.key).order = i;
    }
  };

  const upsert = (raw, defaultOrder) => {
    if (!raw || typeof raw !== 'object') return;
    const key = raw.key !== undefined ? raw.key : (raw.id !== undefined ? raw.id : raw.nodeId);
    if (key === undefined || key === null) throw new TypeError('layoutDelta node patch requires key');
    let node = next.byKey.get(key);
    const isNew = !node;
    const hasParentField = Object.prototype.hasOwnProperty.call(raw, 'parentKey')
      || Object.prototype.hasOwnProperty.call(raw, 'parentId')
      || Object.prototype.hasOwnProperty.call(raw, 'parent');
    if (isNew) {
      node = { key, parentKey: null, order: defaultOrder !== undefined ? defaultOrder : 0, tag: 'div', style: {}, text: undefined, children: [] };
      ownedNodes.add(node);
      next.byKey.set(key, node);
      next.nodes.push(node);
    } else if (hasParentField || raw.order !== undefined
      || raw.style !== undefined || raw.computedStyle !== undefined
      || raw.tag !== undefined || raw.textBundle || raw.bundle
      || raw.text !== undefined || raw.advances || raw.intrinsic !== undefined) {
      node = cowNode(key);
    }
    const prevParent = node.parentKey;
    let nextParent = prevParent;
    if (hasParentField) {
      const p = raw.parentKey !== undefined ? raw.parentKey : (raw.parentId !== undefined ? raw.parentId : raw.parent);
      nextParent = p === undefined || p === -1 ? null : p;
    }

    if (raw.style !== undefined || raw.computedStyle !== undefined) {
      const patchStyle = normalizeKernelStyle(raw.style || raw.computedStyle);
      node.style = { ...node.style, ...patchStyle };
    }
    if (raw.tag !== undefined) node.tag = String(raw.tag);
    if (raw.textBundle || raw.bundle) {
      node.textBundle = raw.textBundle || raw.bundle;
      node.text = node.textBundle.text;
      delete node.advances;
    } else if (raw.text !== undefined) {
      node.text = String(raw.text);
      delete node.advances;
      if (patch.clearTextBundle !== true) {
        node.textBundle = undefined;
      }
    } else if (raw.advances) {
      node.advances = raw.advances;
      node.textBundle = undefined;
    }
    if (raw.intrinsic !== undefined) node.intrinsic = raw.intrinsic;

    if (hasParentField || raw.order !== undefined || isNew) {
      const prevSiblings = prevParent !== null && prevParent !== undefined && next.byKey.has(prevParent) ? mutableChildren(prevParent) : next.roots;
      const prevIdx = prevSiblings.indexOf(node);
      if (prevIdx >= 0) prevSiblings.splice(prevIdx, 1);
      node.parentKey = nextParent;
      const siblings = nextParent !== null && nextParent !== undefined ? mutableChildren(nextParent) : next.roots;
      const targetIdx = raw.order !== undefined
        ? Math.max(0, Math.min(siblings.length, Number(raw.order) >>> 0))
        : (defaultOrder !== undefined ? Math.max(0, Math.min(siblings.length, Number(defaultOrder) >>> 0)) : siblings.length);
      siblings.splice(targetIdx, 0, node);
    }
    node = next.byKey.get(key) || node;
    renumber(Array.from(node.children || []));
    node = next.byKey.get(key) || node;
    const sibParent = node.parentKey;
    const sibs = sibParent !== null && sibParent !== undefined && next.byKey.has(sibParent)
      ? next.byKey.get(sibParent).children
      : next.roots;
    renumber(Array.from(sibs));

    if (Array.isArray(raw.children)) {
      const childKeys = raw.children.map((c) => (isPlainObject(c) ? (c.key !== undefined ? c.key : c.id) : c));
      for (const c of Array.from(next.byKey.get(key).children)) {
        if (!childKeys.includes(c.key)) removeKey(c.key);
      }
      raw.children.forEach((c, ci) => {
        const childRaw = isPlainObject(c) ? { ...c, parentKey: key, order: ci } : { key: c, parentKey: key, order: ci };
        upsert(childRaw, ci);
      });
    }
  };

  for (const r of patch.remove || patch.removeKeys || []) removeKey(typeof r === 'object' ? (r.key !== undefined ? r.key : r.id) : r);

  for (const n of patch.nodes || []) upsert(n, n && n.order !== undefined ? n.order : undefined);

  for (const op of patch.ops || []) {
    const name = String(op.op || op.type || '').toLowerCase().replace(/_/g, '');
    if (name === 'setstyle') {
      const key = op.key !== undefined ? op.key : (op.id !== undefined ? op.id : op.nodeId);
      upsert({ key, style: op.style });
    } else if (name === 'settext') {
      const key = op.key !== undefined ? op.key : (op.id !== undefined ? op.id : op.nodeId);
      if (op.bundle || op.textBundle) upsert({ key, textBundle: op.bundle || op.textBundle });
      else upsert({ key, text: op.text !== undefined ? op.text : '', advances: op.advances });
    } else if (name === 'insertnode' || name === 'insert') {
      const rec = op.record || op.node || op;
      upsert(rec, rec && rec.order !== undefined ? rec.order : (op.order !== undefined ? op.order : undefined));
    } else if (name === 'removenode' || name === 'removesubtree' || name === 'remove') {
      removeKey(op.key !== undefined ? op.key : (op.id !== undefined ? op.id : op.nodeId));
    } else if (name === 'movenode' || name === 'move') {
      const key = op.key !== undefined ? op.key : (op.id !== undefined ? op.id : op.nodeId);
      upsert({ key, parentKey: op.parentKey !== undefined ? op.parentKey : null, order: op.order });
    } else if (name === 'setchildrenorder') {
      const pk = op.parentKey !== undefined ? op.parentKey : null;
      const keys = op.childKeys || op.children || op.childIds || [];
      const ordered = [];
      const orderedKeySet = new Set();
      for (let i = 0; i < keys.length; i += 1) {
        const child = next.byKey.get(keys[i]);
        if (child) {
          if (child.order !== i) cowNode(keys[i]).order = i;
          ordered.push(next.byKey.get(keys[i]));
          orderedKeySet.add(keys[i]);
        }
      }
      const currentList = pk !== null && pk !== undefined && next.byKey.has(pk) ? next.byKey.get(pk).children : next.roots;
      for (const c of Array.from(currentList)) {
        if (orderedKeySet.has(c.key)) continue;
        const cur = next.byKey.get(c.key);
        if (!cur) continue;
        const idx = ordered.length;
        if (cur.order !== idx) cowNode(cur.key).order = idx;
        ordered.push(next.byKey.get(cur.key));
      }
      if (pk !== null && pk !== undefined && next.byKey.has(pk)) {
        const parent = cowNode(pk);
        parent.children = ordered;
        ownedChildren.add(parent);
      } else {
        next.roots = ordered;
      }
    } else if (name === 'replacechildren') {
      const pk = op.parentKey !== undefined ? op.parentKey : null;
      upsert({ key: pk, children: (op.childKeys || op.children || []).map((k) => (isPlainObject(k) ? k : next.byKey.get(k) || { key: k })) });
    } else if (name === 'setviewport') {
      const vp = op.viewport || op;
      next.viewport = { width: vp.width ?? next.viewport.width, height: vp.height ?? next.viewport.height, dpr: vp.dpr ?? next.viewport.dpr };
    } else {
      throw new Error(`layoutDelta: unsupported op '${op.op || op.type}'`);
    }
  }

  next.nodes = [];
  next.byKey = new Map();
  const rebuildFlat = (list) => {
    for (const n of list) {
      next.nodes.push(n);
      next.byKey.set(n.key, n);
      rebuildFlat(n.children);
    }
  };
  rebuildFlat(next.roots);
  for (let i = 0; i < next.nodes.length; i += 1) {
    const n = next.nodes[i];
    if (n.text !== undefined && (!n.textBundle || n.textBundle.text !== String(n.text))) {
      const tb = makeTextBundleForNode({ text: n.text }, n.style || {}, activeTextProvider);
      if (tb) cowNode(n.key).textBundle = tb;
    }
  }
  return next;
}

function siblingIndexInModel(model, key) {
  const n = model.byKey.get(key);
  if (!n) return -1;
  const siblings = n.parentKey === null || n.parentKey === undefined
    ? model.roots
    : (model.byKey.get(n.parentKey) ? model.byKey.get(n.parentKey).children : model.roots);
  return siblings.indexOf(n);
}

export function diffModelsForKernel(prevModel, nextModel, textProvider) {
  const nodesPatch = [];
  const removedKeys = [];
  for (const [key] of prevModel.byKey) {
    if (!nextModel.byKey.has(key)) removedKeys.push(key);
  }
  for (const n of nextModel.nodes) {
    const prev = prevModel.byKey.get(n.key);
    const pk = n.parentKey === null || n.parentKey === undefined ? null : n.parentKey;
    const nextIdx = siblingIndexInModel(nextModel, n.key);
    const tb = n.textBundle || (n.text !== undefined && String(n.text).length > 0 ? makeTextBundleForNode(n, n.style || {}, textProvider) : null);

    if (!prev) {
      const entry = { key: n.key, parentKey: pk, order: nextIdx, tag: n.tag || 'div', style: n.style || {} };
      if (tb) entry.textBundle = tb;
      nodesPatch.push(entry);
      continue;
    }
    const item = { key: n.key };
    let touched = false;
    const prevPk = prev.parentKey === undefined ? null : prev.parentKey;
    const prevIdx = siblingIndexInModel(prevModel, n.key);
    if (pk !== prevPk || nextIdx !== prevIdx) {
      item.parentKey = pk;
      item.order = nextIdx;
      touched = true;
    }
    if (JSON.stringify(prev.style || {}) !== JSON.stringify(n.style || {})) {
      item.style = n.style || {};
      touched = true;
    }
    const prevBundle = prev.textBundle || (prev.text !== undefined && String(prev.text).length > 0 ? makeTextBundleForNode(prev, prev.style || {}, textProvider) : null);
    const prevBKey = prevBundle ? JSON.stringify(prevBundle) : `text:${prev.text !== undefined ? String(prev.text) : ''}`;
    const nextBKey = tb ? JSON.stringify(tb) : `text:${n.text !== undefined ? String(n.text) : ''}`;
    if (prevBKey !== nextBKey) {
      if (tb) item.textBundle = tb;
      else item.text = n.text !== undefined ? String(n.text) : '';
      touched = true;
    }
    if (n.intrinsic !== prev.intrinsic && n.intrinsic !== undefined) {
      item.intrinsic = n.intrinsic;
      touched = true;
    }
    if (touched) nodesPatch.push(item);
  }
  return {
    nodes: nodesPatch,
    ...(removedKeys.length > 0 ? { remove: removedKeys } : {}),
  };
}

/**
 * Computes LK2 delta ops (UpsertStyle/SetStyle/SetText/MoveNode/RemoveSubtree/InsertNode)
 * between a pre-delta model and a post-delta model for baseline LK2 comparison.
 */
export function buildLk2OpsBetweenModels(prevModel, nextModel, textProvider, lk2State) {
  const ops = [];
  const { idByKey, styleCache, textCache } = lk2State;
  let nextNumericId = lk2State.nextNumericId || 1;
  const allocNumId = () => { while ([...idByKey.values()].includes(nextNumericId)) nextNumericId += 1; return nextNumericId++; };
  lk2State.nextNumericId = nextNumericId;

  const styleIdFor = (style) => {
    const key = JSON.stringify(style || {});
    if (styleCache.has(key)) return styleCache.get(key);
    const id = styleCache.size + 1;
    styleCache.set(key, id);
    ops.push({ op: 'UpsertStyle', styleId: id, style: style || {} });
    return id;
  };
  const textIdFor = (bundle) => {
    if (!bundle || !bundle.text) return 1;
    const key = JSON.stringify(bundle);
    if (textCache.has(key)) return textCache.get(key);
    const id = textCache.size + 1;
    textCache.set(key, id);
    ops.push({ op: 'UpsertText', textId: id, bundle });
    return id;
  };

  const removedIdSet = new Set();
  const toRemoveKeys = [];
  for (const [key] of prevModel.byKey) {
    if (!nextModel.byKey.has(key) && idByKey.has(key)) toRemoveKeys.push(key);
  }
  const removeKeySet = new Set(toRemoveKeys);
  for (const key of toRemoveKeys) {
    let anc = prevModel.byKey.get(key) ? prevModel.byKey.get(key).parentKey : null;
    let coveredByAncestor = false;
    while (anc !== null && anc !== undefined) {
      if (removeKeySet.has(anc)) { coveredByAncestor = true; break; }
      const ancNode = prevModel.byKey.get(anc);
      anc = ancNode ? ancNode.parentKey : null;
    }
    if (!coveredByAncestor) {
      ops.push({ op: 'RemoveSubtree', nodeId: idByKey.get(key) });
    }
  }
  for (const key of toRemoveKeys) {
    removedIdSet.add(idByKey.get(key));
    idByKey.delete(key);
  }

  // Pass 1: insert new nodes (parents before children, strictly ascending numeric ids).
  const newNodes = [];
  for (const n of nextModel.nodes) {
    if (!idByKey.has(n.key) && !prevModel.byKey.has(n.key)) {
      if (n.parentKey !== null && n.parentKey !== undefined && !prevModel.byKey.has(n.parentKey)) {
        // parent is also new — check it appears earlier in nextModel.nodes (DFS order guarantees it)
        const parentIdx = nextModel.nodes.indexOf(n.parentKey !== undefined ? nextModel.byKey.get(n.parentKey) : n);
        const selfIdx = nextModel.nodes.indexOf(n);
        if (parentIdx >= selfIdx) throw new Error(`buildLk2OpsBetweenModels: parent ${n.parentKey} must precede child ${n.key}`);
      }
      newNodes.push(n);
    }
  }
  for (const n of newNodes) {
    const id = allocNumId();
    lk2State.nextNumericId = nextNumericId;
    idByKey.set(n.key, id);
    const tb = n.textBundle || (n.text ? makeTextBundleForNode(n, n.style || {}, textProvider) : null);
    const styleId = styleIdFor(n.style || {});
    const textRef = textIdFor(tb);
    ops.push({
      op: 'InsertNode',
      record: {
        id,
        parentId: n.parentKey === null || n.parentKey === undefined ? null : idByKey.get(n.parentKey),
        order: siblingIndexInModel(nextModel, n.key),
        styleId,
        textRef,
        tag: n.tag || 'div',
      },
    });
  }

  // Pass 2: style / text / move updates on surviving pre-existing nodes.
  for (const n of nextModel.nodes) {
    const prev = prevModel.byKey.get(n.key);
    if (!prev || !idByKey.has(n.key)) continue;
    const id = idByKey.get(n.key);
    if (JSON.stringify(prev.style || {}) !== JSON.stringify(n.style || {})) {
      const sid = styleIdFor(n.style || {});
      ops.push({ op: 'SetStyle', nodeId: id, styleId: sid });
    }
    const prevBundle = prev.textBundle || (prev.text ? makeTextBundleForNode(prev, prev.style || {}, textProvider) : null);
    const nextBundle = n.textBundle || (n.text ? makeTextBundleForNode(n, n.style || {}, textProvider) : null);
    const prevBKey = prevBundle && prevBundle.text ? JSON.stringify(prevBundle) : '';
    const nextBKey = nextBundle && nextBundle.text ? JSON.stringify(nextBundle) : '';
    if (prevBKey !== nextBKey) {
      const tid = textIdFor(nextBundle);
      ops.push({ op: 'SetText', nodeId: id, textRef: tid });
    }
    const prevPk = prev.parentKey === undefined ? null : prev.parentKey;
    const nextPk = n.parentKey === undefined ? null : n.parentKey;
    const prevIdx = siblingIndexInModel(prevModel, n.key);
    const nextIdx = siblingIndexInModel(nextModel, n.key);
    if (prevPk !== nextPk || prevIdx !== nextIdx) {
      ops.push({ op: 'MoveNode', nodeId: id, parentId: nextPk === null ? null : idByKey.get(nextPk), order: nextIdx });
    }
  }
  lk2State.nextNumericId = nextNumericId;
  return ops;
}

const SHARED_SESSION_COUNTER_STATE = new WeakMap();
let GLOBAL_CLEAN_FULL_SEQ = 1;

function releaseLk2SessionKeys(lk2) {
  if (!lk2 || typeof lk2.ownedTreeKeys !== 'function' || typeof lk2.releaseTreeKey !== 'function') return 0;
  const keys = Array.from(lk2.ownedTreeKeys());
  let released = 0;
  for (const key of keys) {
    try {
      lk2.releaseTreeKey(key, { reset: true });
    } catch {
      try { lk2.releaseTreeKey(key, { reset: false }); } catch { /* already released */ }
    }
    if (!lk2.ownedTreeKeys().includes(key)) released += 1;
  }
  return released;
}

export class MountIRKernelBridge {
  constructor({ session, exports: rawExports, sessionOptions, textProvider, textProviderOptions, viewport, baselineWasmBytes, baselineSession, baselineModule, componentExpander, ownsSession } = {}) {
    if (!session && !rawExports) throw new TypeError('MountIRKernelBridge requires session or kernel exports');
    this.session = session;
    this.ownsSession = ownsSession !== undefined ? Boolean(ownsSession) : !session;
    this._ownedTreeKeys = new Set();
    this.textProvider = textProvider || createTextMeasurementProvider({ mode: 'synthetic' });
    this.textProviderOptions = textProviderOptions || null;
    this.componentExpander = componentExpander || null;
    this.defaultViewport = viewport ? { width: viewport.width, height: viewport.height, dpr: viewport.dpr === undefined ? 1 : viewport.dpr } : { ...DEFAULT_VIEWPORT };
    this._trees = new Map();
    this._cleanTrees = new Map();
    this._disposed = false;
    this._lk2Module = baselineModule || null;
    this._lk2WasmBytes = baselineWasmBytes || null;
    this._sharedBaselineSession = baselineSession || null;
    this.counters = {
      mountTreeCalls: 0,
      updateDeltaCalls: 0,
      cleanFullMountCalls: 0,
      layoutFullCalls: 0,
      layoutDeltaCalls: 0,
      auditStepCalls: 0,
      auditStepFullCalls: 0,
      auditStepDeltaCalls: 0,
      lk2SendFullCalls: 0,
      lk2SendDeltaCalls: 0,
      lk2KernelStepCalls: 0,
      resyncRecoveredCount: 0,
      forceFullDeltaCount: 0,
      nonOkResultCount: 0,
      disposeTreeCalls: 0,
      disposeAllCalls: 0,
      auditSessionFreeCalls: 0,
    };
    this._auditStepProxyInstalled = false;
    this._lastResults = new Map();
    if (rawExports && session) this._installAuditStepProxy();
    else if (session && session.exports) this._installAuditStepProxy();
    this._sessionOptions = sessionOptions || {};
  }

  static async create(options = {}) {
    const wasmSource = options.wasmBytes || options.wasmSource || options.exports;
    if (!wasmSource && !options.session) throw new TypeError('MountIRKernelBridge.create requires options.wasmBytes (Uint8Array/ArrayBuffer), wasm exports, or options.session');
    let textProvider = options.textProvider || null;
    if (!textProvider && options.textProviderOptions) textProvider = await createTextMeasurementProvider(options.textProviderOptions);
    const session = options.session || await createAuditKernelSession(wasmSource, options.sessionOptions || {});
    const ownsSession = options.ownsSession !== undefined ? Boolean(options.ownsSession) : !options.session;
    let baselineModule = options.baselineModule || null;
    if (!baselineModule && options.baselineWasmBytes) baselineModule = await WebAssembly.compile(options.baselineWasmBytes);
    const bridge = new MountIRKernelBridge({
      session,
      sessionOptions: options.sessionOptions,
      textProvider,
      viewport: options.viewport,
      baselineWasmBytes: options.baselineWasmBytes,
      baselineModule,
      baselineSession: options.baselineSession,
      componentExpander: options.componentExpander || null,
      ownsSession,
    });
    return bridge;
  }

  _installAuditStepProxy() {
    if (this._auditStepProxyInstalled || !this.session || !this.session.exports) return;
    const sess = this.session;
    let shared = SHARED_SESSION_COUNTER_STATE.get(sess);
    if (!shared) {
      const targets = new Set();
      const bump = (field, delta = 1) => { for (const c of targets) c[field] += delta; };
      const bumpKind = (kind) => {
        for (const c of targets) {
          c.auditStepCalls += 1;
          if (kind === 0) c.auditStepFullCalls += 1;
          else if (kind === 1) c.auditStepDeltaCalls += 1;
        }
      };
      const origMountTree = sess.mountTree.bind(sess);
      const origUpdateDelta = sess.updateDelta.bind(sess);
      sess.mountTree = (...args) => {
        bump('mountTreeCalls');
        return origMountTree(...args);
      };
      sess.updateDelta = (...args) => {
        bump('updateDeltaCalls');
        return origUpdateDelta(...args);
      };

      const origExports = sess.exports;
      const origStep = origExports.audit_step;
      const origFree = origExports.audit_session_free;
      sess.exports = {
        ...origExports,
        audit_step: typeof origStep === 'function' ? (...args) => {
          bumpKind(args[1]);
          return origStep.apply(origExports, args);
        } : origStep,
        audit_session_free: typeof origFree === 'function' ? (...args) => {
          bump('auditSessionFreeCalls');
          return origFree.apply(origExports, args);
        } : origFree,
      };
      shared = { targets };
      SHARED_SESSION_COUNTER_STATE.set(sess, shared);
    }
    shared.targets.add(this.counters);
    this._sharedCounterTargets = shared.targets;
    this._auditStepProxyInstalled = true;
  }

  _assertAlive() {
    if (this._disposed) throw new Error('MountIRKernelBridge is disposed');
  }

  _wrapResult(res, model, kind, extra = {}) {
    const rectMap = soaToRectMap(res.boxesSoA, res.boxCount);
    const out = {
      ok: res.status === AUDIT_STATUS_OK,
      status: res.status,
      needsFull: Boolean(res.needsFull),
      kind: res.kind || kind,
      resyncRecovered: Boolean(res.resyncRecovered),
      boxCount: res.boxCount,
      boxesSoA: res.boxesSoA,
      rects: rectMap,
      viewport: res.viewport,
      model,
      ...extra,
    };
    let componentRectsCache = null;
    Object.defineProperty(out, 'componentRects', {
      enumerable: true,
      configurable: true,
      get() {
        if (!componentRectsCache) {
          componentRectsCache = new Map();
          for (const [key, entry] of rectMap) componentRectsCache.set(key, entry.rect.slice());
        }
        return componentRectsCache;
      },
    });
    return out;
  }

  _toLayoutModel(componentsOrDescriptor, vp) {
    if (componentsOrDescriptor && componentsOrDescriptor.byKey instanceof Map) return componentsOrDescriptor;
    const expander = this.componentExpander;
    const isComponentList = Array.isArray(componentsOrDescriptor) && componentsOrDescriptor.length > 0
      && componentsOrDescriptor.every((n) => n && typeof n === 'object' && (n.template || n.templateName || n.name) && !n.style && !n.tag && !n.layoutNode);
    if (expander && (isComponentList || (componentsOrDescriptor && componentsOrDescriptor.__mountIRComponents))) {
      const list = Array.isArray(componentsOrDescriptor)
        ? componentsOrDescriptor
        : (componentsOrDescriptor.__mountIRList || componentsOrDescriptor.list || componentsOrDescriptor.components || []);
      const built = expander(list, { viewport: vp, textProvider: this.textProvider });
      const model = buildLayoutModel(built.nodes || built, { viewport: built.viewport || vp, textProvider: this.textProvider });
      model.textProvider = this.textProvider;
      return model;
    }
    return buildLayoutModel(componentsOrDescriptor, { viewport: vp, textProvider: this.textProvider });
  }

  layoutFull(treeKey, componentsOrDescriptor, options = {}) {
    this._assertAlive();
    // M270 sub-segment instrumentation (measurement only; never alters results,
    // counters, or gate values). cloneMs covers only the getTreeModel clone path;
    // layoutFull itself stores the model by reference, so cloneMs stays 0 here and
    // is populated by getTreeModel() below.
    const seg = emptyBridgeLayoutFullSegments();
    const tStart = perfNow();
    const vp = options.viewport || (isPlainObject(componentsOrDescriptor) && componentsOrDescriptor.viewport) || this.defaultViewport;
    const tModel0 = perfNow();
    const model = this._toLayoutModel(componentsOrDescriptor, vp);
    seg.toLayoutModelMs = round6Ms(perfNow() - tModel0);
    model.textProvider = this.textProvider;
    const tDesc0 = perfNow();
    const descriptor = modelToMountDescriptor(model, this.textProvider);
    seg.describeMs = round6Ms(perfNow() - tDesc0);

    this.counters.layoutFullCalls += 1;
    const tMount0 = perfNow();
    const { result: res, segments: fullSeg } = timeKernelFullSubSegments(this.session, () => this.session.mountTree(treeKey, descriptor));
    seg.mountTreeMs = round6Ms(perfNow() - tMount0);
    seg.buildModelMs = fullSeg.buildModelMs;
    seg.runCanonicalFullMs = fullSeg.runCanonicalFullMs;
    seg.buildFullRecordsMs = fullSeg.buildFullRecordsMs;
    seg.writeStyleBufferMs = fullSeg.writeStyleBufferMs;
    seg.writeBuffersToWasmMs = fullSeg.writeBuffersToWasmMs;
    seg.auditStepMs = fullSeg.auditStepMs;
    // commitMs / sessionOtherMs are DERIVED residuals, not separately timed: commitMs =
    // mountTree minus its only two timed parts, covering session._commitModel +
    // session._makeResult + any other untimed remainder inside mountTree; sessionOtherMs =
    // runCanonicalFull minus its four timed sub-steps. Hierarchy sums through these fields
    // are therefore tautological and must not be read as independent closure checks.
    seg.commitMs = Math.max(0, round6Ms(seg.mountTreeMs - seg.buildModelMs - seg.runCanonicalFullMs));
    seg.sessionOtherMs = Math.max(0, round6Ms(seg.runCanonicalFullMs - seg.buildFullRecordsMs - seg.writeStyleBufferMs - seg.writeBuffersToWasmMs - seg.auditStepMs));
    if (res.status !== AUDIT_STATUS_OK) this.counters.nonOkResultCount += 1;
    if (res.status === AUDIT_STATUS_OK) {
      this._trees.set(treeKey, { model, kind: 'mount' });
      this._ownedTreeKeys.add(treeKey);
    }
    const tWrap0 = perfNow();
    const out = this._wrapResult(res, model, 'full', { descriptor });
    seg.wrapMs = round6Ms(perfNow() - tWrap0);
    seg.totalMs = round6Ms(perfNow() - tStart);
    out.timingSegments = seg;
    this.lastLayoutFullSegments = seg;
    this._lastResults.set(treeKey, out);
    return out;
  }

  layoutDelta(treeKey, patch, options = {}) {
    this._assertAlive();
    const rec = this._trees.get(treeKey);
    if (!rec) throw new Error(`layoutDelta: treeKey '${String(treeKey)}' is not mounted via layoutFull`);
    this.counters.layoutDeltaCalls += 1;

    let nextModel;
    let kernelPatch;
    let inputKind = 'delta';
    if (Array.isArray(patch) || (patch && Array.isArray(patch.nodes) && patch.__fullSnapshot === true)) {
      nextModel = patch && patch.byKey ? patch : this._toLayoutModel(patch, rec.model.viewport);
      nextModel.textProvider = this.textProvider;
      kernelPatch = { __full: modelToMountDescriptor(nextModel, this.textProvider) };
    } else if (patch && Array.isArray(patch.ops) && patch.ops.some((o) => String(o.op || '').toLowerCase() === 'full')) {
      nextModel = this._toLayoutModel(patch.full || patch.descriptor, rec.model.viewport);
      nextModel.textProvider = this.textProvider;
      kernelPatch = { __full: modelToMountDescriptor(nextModel, this.textProvider) };
    } else {
      nextModel = applyPatchToLocalModel(rec.model, patch || {}, this.textProvider);
      nextModel.textProvider = this.textProvider;
      kernelPatch = diffModelsForKernel(rec.model, nextModel, this.textProvider);
      if (patch && patch.forceFull) kernelPatch = { __full: modelToMountDescriptor(nextModel, this.textProvider) };
    }

    if (kernelPatch.__full) {
      this.counters.forceFullDeltaCount += 1;
      const descriptor = kernelPatch.__full;
      const res = this.session.mountTree(treeKey, descriptor);
      if (res.status !== AUDIT_STATUS_OK) this.counters.nonOkResultCount += 1;
      this._trees.set(treeKey, { model: nextModel, kind: 'mount' });
      this._ownedTreeKeys.add(treeKey);
      inputKind = 'full';
      const out = this._wrapResult(res, nextModel, 'full', { patch, appliedKernelPatch: kernelPatch, descriptor });
      out.kernelPatchKind = inputKind;
      out.prevModel = rec.model;
      this._lastResults.set(treeKey, out);
      return out;
    }

    const res = this.session.updateDelta(treeKey, kernelPatch, options.sessionOptions || {});
    if (res.status !== AUDIT_STATUS_OK) this.counters.nonOkResultCount += 1;
    if (res.resyncRecovered) this.counters.resyncRecoveredCount += 1;

    if (res.status === AUDIT_STATUS_OK || res.resyncRecovered) {
      this._trees.set(treeKey, { model: nextModel, kind: 'delta' });
      this._ownedTreeKeys.add(treeKey);
    }
    const out = this._wrapResult(res, nextModel, 'delta', { patch, appliedKernelPatch: kernelPatch, prevModel: rec.model });
    out.kernelPatchKind = res.kind || 'delta';
    this._lastResults.set(treeKey, out);
    return out;
  }

  cleanFull(treeKey, componentsOrDescriptor, options = {}) {
    this._assertAlive();
    const cleanKey = `${String(treeKey)}::cleanfull::${GLOBAL_CLEAN_FULL_SEQ++}`;
    const rec = this._trees.get(treeKey);
    const vp = options.viewport || (isPlainObject(componentsOrDescriptor) && componentsOrDescriptor.viewport) || (rec ? rec.model.viewport : this.defaultViewport);
    const modelInput = componentsOrDescriptor !== undefined && componentsOrDescriptor !== null
      ? componentsOrDescriptor
      : (rec ? rec.model : undefined);
    const model = this._toLayoutModel(modelInput, vp);
    const descriptor = modelToMountDescriptor(model, this.textProvider);
    this.counters.cleanFullMountCalls += 1;
    const res = this.session.mountTree(cleanKey, descriptor);
    this.session.dispose(cleanKey);
    const out = this._wrapResult(res, model, 'clean-full', { cleanTreeKey: cleanKey, descriptor, disposedAfter: true });
    this._cleanTrees.set(treeKey, out);
    return out;
  }

  compareWithCleanFull(treeKey, componentsOrDescriptor, options = {}) {
    const current = options.actualResult || this._lastResults.get(treeKey);
    if (!current) throw new Error(`compareWithCleanFull: no cached layout result for treeKey '${String(treeKey)}'`);
    const rec = this._trees.get(treeKey);
    const modelInput = componentsOrDescriptor !== undefined && componentsOrDescriptor !== null
      ? componentsOrDescriptor
      : (rec ? rec.model : current.model);
    const clean = this.cleanFull(treeKey, modelInput, options);
    const mode = options.mode || 'rect';
    const cmp = compareRectMaps(current.rects, clean.rects, options.tolerancePx || DEFAULT_TOLERANCE_PX, mode);
    return { ...cmp, current, clean };
  }

  getTreeModel(treeKey) {
    const rec = this._trees.get(treeKey);
    if (!rec) return null;
    const tClone0 = perfNow();
    const cloned = cloneModel(rec.model);
    const cloneMs = round6Ms(perfNow() - tClone0);
    this.lastModelCloneMs = cloneMs;
    const last = this._lastResults.get(treeKey);
    if (last && last.timingSegments) last.timingSegments.cloneMs = cloneMs;
    return cloned;
  }

  /** Read-only view of the stored authoritative model (no clone); callers must not mutate it. */
  getTreeModelRef(treeKey) {
    const rec = this._trees.get(treeKey);
    return rec ? rec.model : null;
  }

  hasTree(treeKey) {
    return this._trees.has(treeKey) && this.session.hasTree(treeKey);
  }

  dispose(treeKey) {
    this.counters.disposeTreeCalls += 1;
    this._lastResults.delete(treeKey);
    this._trees.delete(treeKey);
    this._ownedTreeKeys.delete(treeKey);
    if (this._disposed) return false;
    return this.session.dispose(treeKey);
  }

  disposeAll() {
    this.counters.disposeAllCalls += 1;
    const ownedKeys = Array.from(this._ownedTreeKeys);
    this._ownedTreeKeys.clear();
    this._trees.clear();
    this._lastResults.clear();
    this._cleanTrees.clear();
    if (this._disposed) return;
    this._disposed = true;
    try {
      if (!this.session) return;
      if (this.ownsSession) {
        if (typeof this.session.disposeAll === 'function') this.session.disposeAll();
        else if (typeof this.session.dispose === 'function') this.session.dispose();
      } else {
        for (const key of ownedKeys) {
          try { this.session.dispose(key); } catch { /* tree already disposed */ }
        }
      }
    } finally {
      if (this._sharedCounterTargets) {
        this._sharedCounterTargets.delete(this.counters);
        this._sharedCounterTargets = null;
      }
    }
  }

  snapshotCounters() {
    return { ...this.counters };
  }

  counterDelta(before) {
    const now = this.snapshotCounters();
    const out = {};
    for (const k of Object.keys(now)) out[k] = now[k] - (before[k] || 0);
    return out;
  }

  // ---- LK2 baseline oracle helpers (read-only baseline wasm) ----

  async createBaselineSession(options = {}) {
    if (!this._lk2Module && this._lk2WasmBytes) this._lk2Module = await WebAssembly.compile(this._lk2WasmBytes);
    if (!this._lk2Module) throw new Error('baseline LK2 wasm not provided to bridge (set baselineWasmBytes or AUDIT_TYPORA_ROOT in tools/tests)');
    const poolSize = options.poolSize || 8;
    const session = await createLk2SessionFromWasm(this._lk2Module, {
      capacity: options.capacity || 4096,
      poolSize,
      treeKeys: options.treeKeys || Array.from({ length: poolSize }, (_, i) => `mountir-lk2:${i}`),
    });
    const origKernelStep = session.exports.kernel_step;
    session.exports = {
      ...session.exports,
      kernel_step: (...args) => {
        this.counters.lk2KernelStepCalls += 1;
        return origKernelStep.apply(session.exports, args);
      },
    };
    return session;
  }

  static buildLk2FullPayload(treeKey, descriptor) {
    const styles = new Map();
    const texts = new Map();
    texts.set(1, { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });
    let nextStyleId = 1;
    let nextTextId = 2;
    let nextNumId = 1;
    const styleIdByKey = new Map();
    const textIdByKey = new Map();
    const idByKey = new Map();
    const keyById = new Map();

    // Allocate numeric ids in topological order (parent before child) using node order or DFS array order.
    for (const n of descriptor.nodes) {
      if (!idByKey.has(n.key)) {
        const id = nextNumId++;
        idByKey.set(n.key, id);
        keyById.set(id, n.key);
      }
      if (n.parentKey !== null && n.parentKey !== undefined && !idByKey.has(n.parentKey)) {
        throw new Error(`buildLk2FullPayload: parent ${n.parentKey} must appear before child ${n.key}`);
      }
    }
    const nodes = descriptor.nodes.map((n, idx) => {
      const id = idByKey.get(n.key);
      const sKey = JSON.stringify(n.style || {});
      let sid = styleIdByKey.get(sKey);
      if (sid === undefined) { sid = nextStyleId++; styleIdByKey.set(sKey, sid); styles.set(sid, n.style || {}); }
      let tid = 1;
      const tb = n.textBundle || (n.text ? makeTextBundleForNode(n, n.style || {}, null) : null);
      if (tb && tb.text) {
        const tKey = JSON.stringify(tb);
        tid = textIdByKey.get(tKey);
        if (tid === undefined) { tid = nextTextId++; textIdByKey.set(tKey, tid); texts.set(tid, tb); }
      }
      const parentId = n.parentKey === null || n.parentKey === undefined ? null : idByKey.get(n.parentKey);
      return { id, parentId, order: idx, styleId: sid, textRef: tid, tag: n.tag || 'div' };
    });
    // Use sibling-local order matching kernel/session.mjs behaviour.
    const sibCount = new Map();
    for (const n of nodes) {
      const pk = n.parentId === null ? '__root__' : n.parentId;
      const ord = sibCount.get(pk) || 0;
      n.order = ord;
      sibCount.set(pk, ord + 1);
    }
    return {
      payload: {
        treeKey,
        viewport: descriptor.viewport || DEFAULT_VIEWPORT,
        flags: 0x06,
        styles: Array.from(styles, ([id, style]) => ({ id, style })),
        texts: Array.from(texts, ([id, bundle]) => ({ id, bundle })),
        nodes,
      },
      idByKey,
      keyById,
      nextNumericId: nextNumId,
      styleCache: new Map(Array.from(styles, ([id, s]) => [JSON.stringify(s), id])),
      textCache: new Map(Array.from(texts, ([id, b]) => [JSON.stringify(b), id])),
    };
  }

  lk2RectMapForIds(lk2Session, idByKey) {
    const soa = lk2Session.soa;
    const map = new Map();
    for (const [key, id] of idByKey) {
      const mapped = soa.idToSlot[id];
      if (!mapped) continue;
      const slot = mapped - 1;
      if (soa.boxIds[slot] !== id) continue;
      const b = slot * 4;
      const rect = [Number(soa.boxRect[b]), Number(soa.boxRect[b + 1]), Number(soa.boxRect[b + 2]), Number(soa.boxRect[b + 3])];
      const contentRect = [Number(soa.boxContent[b]), Number(soa.boxContent[b + 1]), Number(soa.boxContent[b + 2]), Number(soa.boxContent[b + 3])];
      map.set(key, {
        key,
        id,
        x: rect[0], y: rect[1], w: rect[2], h: rect[3],
        rect,
        contentX: contentRect[0], contentY: contentRect[1], contentW: contentRect[2], contentH: contentRect[3],
        contentRect,
      });
    }
    return map;
  }

  releaseBaselineSession(lk2) {
    return releaseLk2SessionKeys(lk2);
  }

  async compareOwnFullWithLk2(descriptorOrResult, options = {}) {
    let descriptor;
    if (descriptorOrResult.descriptor && Array.isArray(descriptorOrResult.descriptor.nodes)) descriptor = descriptorOrResult.descriptor;
    else if (descriptorOrResult.model) descriptor = modelToMountDescriptor(descriptorOrResult.model, this.textProvider);
    else descriptor = descriptorOrResult;
    const lk2 = options.lk2Session || await this.createBaselineSession({ poolSize: 2 });
    let result = null;
    try {
      const tk = options.treeKey || lk2.poolKeys.find((k) => lk2.ownedTreeKeys().includes(k)) || lk2.activeTreeKey;
      this.counters.lk2SendFullCalls += 1;
      const { payload, idByKey, styleCache, textCache } = MountIRKernelBridge.buildLk2FullPayload(tk, descriptor);
      const summary = lk2.sendFull({ ...payload, treeKey: tk });
      if (summary.status !== 0) throw new Error(`LK2 sendFull failed status=${summary.status}`);
      const lk2Map = this.lk2RectMapForIds(lk2, idByKey);
      const ownMap = descriptorOrResult.rects instanceof Map ? descriptorOrResult.rects : soaToRectMap(descriptorOrResult.boxesSoA, descriptorOrResult.boxCount);
      const rectCmp = compareRectMaps(ownMap, lk2Map, options.tolerancePx || DEFAULT_TOLERANCE_PX, options.mode || 'rect');
      const contentCmp = compareRectMaps(ownMap, lk2Map, options.tolerancePx || DEFAULT_TOLERANCE_PX, 'content');
      result = {
        ok: rectCmp.ok,
        maxAbsDiffPx: rectCmp.maxAbsDiffPx,
        contentMaxAbsDiffPx: contentCmp.maxAbsDiffPx,
        rectCmp,
        contentCmp,
        ownMap,
        lk2Map,
        idByKey,
        styleCache,
        textCache,
        lk2TreeKey: tk,
      };
    } finally {
      if (lk2 !== options.lk2Session) releaseLk2SessionKeys(lk2);
    }
    result.lk2OwnedKeysAfterRelease = lk2.ownedTreeKeys().length;
    return result;
  }

  /** Compares L2 own-kernel incremental delta against Clean Full and baseline LK2 delta. */
  async compareDeltaWithLk2Baseline(treeKey, patch, options = {}) {
    const beforeModel = options.baseModel ? buildLayoutModel(options.baseModel, { textProvider: this.textProvider }) : this.getTreeModel(treeKey);
    const ownRes = this.layoutDelta(treeKey, patch);
    const lk2 = options.lk2Session || await this.createBaselineSession({ poolSize: 2 });
    let result = null;
    try {
      const tk = options.lk2TreeKey || lk2.poolKeys.find((k) => lk2.ownedTreeKeys().includes(k)) || lk2.activeTreeKey;
      const beforeDesc = modelToMountDescriptor(beforeModel, this.textProvider);
      const afterDesc = modelToMountDescriptor(ownRes.model, this.textProvider);

      this.counters.lk2SendFullCalls += 1;
      const built = MountIRKernelBridge.buildLk2FullPayload(tk, beforeDesc);
      built.nextNumericId = beforeDesc.nodes.length + 1;
      const fullSummary = lk2.sendFull({ ...built.payload, treeKey: tk });
      if (fullSummary.status !== 0) throw new Error(`LK2 initial sendFull status=${fullSummary.status}`);

      const ops = buildLk2OpsBetweenModels(beforeModel, ownRes.model, this.textProvider, built);
      this.counters.lk2SendDeltaCalls += ops.length > 0 ? 1 : 0;
      if (ops.length > 0) {
        const dSum = lk2.sendDelta({ treeKey: tk, viewport: afterDesc.viewport, ops });
        if (dSum.status !== 0) throw new Error(`LK2 sendDelta status=${dSum.status}`);
      }
      const lk2Map = this.lk2RectMapForIds(lk2, built.idByKey);
      const cleanOwn = this.cleanFull(`${treeKey}-l2cmp`, ownRes.model);
      const cmpDeltaVsCleanOwn = compareRectMaps(ownRes.rects, cleanOwn.rects, options.tolerancePx || DEFAULT_TOLERANCE_PX);
      const cmpOwnVsLk2 = compareRectMaps(ownRes.rects, lk2Map, options.tolerancePx || DEFAULT_TOLERANCE_PX);
      const cmpCleanOwnVsLk2 = compareRectMaps(cleanOwn.rects, lk2Map, options.tolerancePx || DEFAULT_TOLERANCE_PX);
      result = {
        ok: cmpDeltaVsCleanOwn.ok && cmpOwnVsLk2.ok,
        ownDeltaResult: ownRes,
        ownDeltaKind: ownRes.kind,
        ownDeltaResyncRecovered: ownRes.resyncRecovered,
        appliedKernelPatch: ownRes.appliedKernelPatch,
        lk2Ops: ops,
        ownDeltaVsCleanFull: cmpDeltaVsCleanOwn,
        ownDeltaVsLk2: cmpOwnVsLk2,
        cleanOwnVsLk2: cmpCleanOwnVsLk2,
        lk2Boxes: lk2Map,
      };
    } finally {
      if (lk2 !== options.lk2Session) releaseLk2SessionKeys(lk2);
    }
    result.lk2OwnedKeysAfterRelease = lk2.ownedTreeKeys().length;
    return result;
  }
}

/**
 * Maps real AIR1 binary package (decoded via M27 adapter) into a kernel layout tree:
 * - root container: position relative, width/height from options.viewport
 * - each AIR1 node: positioned by style if provided (nodeStyles[localIndex]) else box [x,y,w,h] at component origin;
 *   nodes with text slots or text-like tags carry `text` (initialTextByNode / slot values) and get textBundle advances.
 */
export function air1ToLayoutNodes(air1Bytes, options = {}) {
  const decoded = decodeAir1WithM27(air1Bytes, options);
  const viewport = options.viewport || DEFAULT_VIEWPORT;
  const templateIndices = options.templateIndices || decoded.templates.map((_, i) => i);
  const outNodes = [];
  const rootKey = options.rootKey || '__air1_root__';
  outNodes.push({
    key: rootKey,
    parentKey: null,
    order: 0,
    tag: 'div',
    style: { position: 'relative', width: `${viewport.width}px`, height: `${viewport.height}px` },
  });
  let orderCounter = 0;
  for (const ti of templateIndices) {
    const t = decoded.templates[ti];
    if (!t) continue;
    const desc = t.desc;
    for (const n of t.nodes) {
      const key = options.keyPrefix ? `${options.keyPrefix}${ti}_${n.localIndex}` : `t${ti}_n${n.localIndex}`;
      const pk = n.parentLocalIndex === null || n.parentLocalIndex === undefined
        ? rootKey
        : (options.keyPrefix ? `${options.keyPrefix}${ti}_n${n.parentLocalIndex}` : `t${ti}_n${n.parentLocalIndex}`);
      const customStyle = options.nodeStyles && options.nodeStyles[n.localIndex] ? options.nodeStyles[n.localIndex] : null;
      const style = customStyle || {
        position: 'absolute',
        left: `${n.box[0]}px`,
        top: `${n.box[1]}px`,
        width: `${n.box[2]}px`,
        height: `${n.box[3]}px`,
      };
      const textSlot = desc.slots.find((s) => s.ownerNodeLocalIndex === n.localIndex && s.type === 'text');
      const slotName = textSlot ? textSlot.name : null;
      const text = options.initialTextByNode && options.initialTextByNode[key] !== undefined
        ? options.initialTextByNode[key]
        : (slotName && options.initialTextBySlot && options.initialTextBySlot[slotName] !== undefined ? options.initialTextBySlot[slotName] : (textSlot ? '0' : undefined));
      outNodes.push({
        key,
        parentKey: pk,
        order: orderCounter++,
        tag: n.tag || 'div',
        style,
        ...(text !== undefined ? { text: String(text) } : {}),
      });
    }
  }
  return { viewport: { ...viewport }, nodes: outNodes, air1Meta: { byteLength: decoded.byteLength, templateCount: decoded.templates.length } };
}

export { AUDIT_STATUS_OK, AUDIT_STATUS_RESYNC, AUDIT_STATUS_PROTOCOL_ERROR, LK2_OPCODES };
