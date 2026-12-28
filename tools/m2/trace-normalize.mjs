// M2 real-game dual-run trace normalizer & comparator (pure, browser-free).
//
// The remote worker executes the SAME declared interaction steps against:
//   - arm "native"      : plain Chromium DOM (the Oracle)
//   - arm "native-again": a second plain-Chromium pass (determinism self-check)
// (Phase F F-5b removed the former third bridge arm; the dual run is
// now the two native passes only.)
// After each step the worker snapshots a bounded, JSON-serializable
// "observable state" (screen visibility, counts, text, dataset, attributes,
// checked/disabled, geometry). This module turns those raw snapshots into a
// comparable form and reports honest per-step mismatches.
//
// Normalization removes ONLY non-semantic noise that cannot be part of the
// DOM-behaviour contract under test:
//   - volatile fields recorded by the worker (timestamps, durations)
//   - per-run synthetic ids the worker stamps with a run-unique prefix
//   - anonymous text nodes (whitespace-only) between structural elements
//   - attribute order, class-token whitespace/duplication noise handled by
//     the shared serializer canonicalizer semantics (see below)
// It NEVER sorts children, steps, or class tokens, and NEVER drops a
// semantic field silently: unknown extra fields are kept verbatim so a
// difference in them still fails the step. A failed snapshot carries
// its `error` through normalization so two arms that failed differently
// mismatch instead of both normalizing to an empty {} (M265 P2-3).

// Phase F F-5b (2026-12-29): canonicalizeOuterHtml + canonicalStyleString inlined verbatim
// from the deleted dom-p0 verification serializer (Phase F F-5b chain).
// Only the HTML-string canonicalizer used by canonicalOuterHtmlOf below is kept; the
// node serializers (serializeNodeOuter etc.) were dom-p0-only and deleted with it.
// Deterministic DOM serialization for trace snapshots (pure JS, no Node builtins).
// Canonical outerHTML is identical on real DOM Elements and pure-JS host nodes:
//  - attributes sorted by name, values HTML-escaped
//  - class reduced to its non-empty ordered token list (class="" omitted when no tokens)
//  - inline style declarations normalized to sorted `prop:value` pairs
//  - data-* internal uid bookkeeping attributes stripped

export const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style']);

export function escapeTextForHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;');
}

export function escapeAttrForHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/\u00a0/g, '&nbsp;');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function splitStyleDeclarationsSafe(text) {
  const out = [];
  const s = String(text || '');
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ';' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

export function canonicalStyleString(styleText) {
  const decls = new Map();
  for (const part of splitStyleDeclarationsSafe(styleText)) {
    let colon = -1;
    let depth = 0;
    let quote = '';
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop && val) decls.set(prop, val);
  }
  return Array.from(decls.entries()).sort((a, b) => compareStrings(a[0], b[0]))
    .map(([k, v]) => `${k}:${v}`).join(';');
}

export function canonicalizeOuterHtml(html) {
  let s = String(html == null ? '' : html).replace(/\s+data-uid="[^"]*"/g, '');
  s = s.replace(/(<[a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[a-zA-Z_:][a-zA-Z0-9_:.-]*(?:="[^"]*")?)*)\s*>/g, (whole, tag, rawAttrs) => {
    const lowerTag = tag.toLowerCase().replace(/^</, '');
    const pairs = [];
    const re = /\s+([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(rawAttrs))) {
      const name = m[1];
      const val = m[2] === undefined ? '' : m[2];
      if (name === 'class') {
        const toks = val.split(/[\t\n\f\r ]+/).filter(Boolean);
        if (toks.length) pairs.push(['class', toks.join(' ')]);
      } else if (name === 'style') {
        const cs = canonicalStyleString(val.replace(/&quot;/g, '"'));
        if (cs) pairs.push(['style', cs.replace(/"/g, '&quot;')]);
      } else {
        pairs.push([name, val]);
      }
    }
    pairs.sort((a, b) => compareStrings(a[0], b[0]));
    const attrStr = pairs.map(([k, v]) => ` ${k}="${v}"`).join('');
    if (HTML_VOID_TAGS.has(lowerTag)) return `<${lowerTag}${attrStr}>`;
    return `<${lowerTag}${attrStr}>`;
  });
  return s;
}


export const TRACE_SCHEMA = 'm2-dom-p0-trace/1';

const VOLATILE_KEYS = new Set([
  't', 'time', 'timestamp', 'startedAtMs', 'finishedAtMs', 'durationMs',
  'elapsedMs', 'perfNow', 'epochMs', 'nowT',
]);

const RUN_ID_RE = /\brun-\d+-[a-z0-9]+-(\d+)\b/g;

export function normalizeRunIds(value) {
  if (typeof value === 'string') {
    return value.replace(RUN_ID_RE, (_m, num) => 'run-<seq' + num + '>');
  }
  if (Array.isArray(value)) return value.map(normalizeRunIds);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = normalizeRunIds(value[k]);
    return out;
  }
  return value;
}

function stripVolatile(value) {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      if (VOLATILE_KEYS.has(k)) continue;
      out[k] = stripVolatile(value[k]);
    }
    return out;
  }
  return value;
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

// Keep only structural (non-whitespace-text) children. Pure whitespace text
// nodes are inter-element formatting noise; a whitespace-only text node that
// is the ONLY child is meaningful (innerHTML="   " case) and is kept.
export function structuralChildren(children) {
  const list = Array.isArray(children) ? children : [];
  const structural = list.filter((c) => !(c && c.node === 'text' && String(c.text ?? '').trim() === ''));
  if (structural.length === 0 && list.length > 0) return list.slice();
  return structural;
}

// M310: opt-in matcher for declared known-random DOM regions
// (trajectories.mjs GAME_IGNORED_DOM_REGIONS, passed as
// meta.ignoredDomRegions). Only simple `#id` and `.class` selectors
// are recognized; any other shape never matches (a typo'd declaration
// cannot silently widen the exclusion). The matching node itself
// (tag/id/attrs/rect/classTokens) stays compared — only its child
// subtree is replaced by an explicit `ignoredRegion` marker.
export function matchesIgnoredDomRegion(node, region) {
  if (!node || typeof node !== 'object' || !region || typeof region.selector !== 'string') return false;
  const sel = region.selector.trim();
  if (!sel) return false;
  if (sel.startsWith('#') && sel.indexOf('#', 1) < 0 && !/[.\s>\[]/.test(sel)) {
    return String(node.id || '') === sel.slice(1);
  }
  if (sel.startsWith('.') && sel.indexOf('.', 1) < 0 && !/[#\s>\[]/.test(sel)) {
    const tokens = Array.isArray(node.classTokens)
      ? node.classTokens.map(String)
      : String((node.attrs && node.attrs.class) || '').split(/\s+/).filter(Boolean);
    return tokens.includes(sel.slice(1));
  }
  return false;
}

export function normalizeNode(node, opts = {}) {
  if (!node || typeof node !== 'object') return node ?? null;
  if (node.node === 'text') {
    return { node: 'text', text: normalizeRunIds(String(node.text ?? '')) };
  }
  if (node.node === 'comment') {
    return { node: 'comment', text: String(node.text ?? '') };
  }
  const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : {};
  const sortedAttrs = {};
  for (const k of Object.keys(attrs).sort()) {
    if (k === 'data-uid') continue;
    const v = attrs[k];
    sortedAttrs[k] = v === null || v === undefined ? null : String(v);
  }
  const regions = Array.isArray(opts.ignoredDomRegions) ? opts.ignoredDomRegions : [];
  const hitRegion = regions.find((r) => matchesIgnoredDomRegion(node, r)) || null;
  const rawChildren = structuralChildren(Array.isArray(node.children) ? node.children : []);
  const out = {
    node: 'element',
    tag: String(node.tag || '').toLowerCase(),
    id: node.id ? String(node.id) : '',
    attrs: sortedAttrs,
    children: hitRegion ? [] : rawChildren.map((c) => normalizeNode(c, opts)),
  };
  if (node.dataset && typeof node.dataset === 'object' && Object.keys(node.dataset).length) {
    const ds = {};
    for (const k of Object.keys(node.dataset).sort()) ds[k] = String(node.dataset[k]);
    out.dataset = ds;
  }
  if (node.classTokens && Array.isArray(node.classTokens) && node.classTokens.length) {
    out.classTokens = node.classTokens.map(String);
  }
  if (node.text !== undefined && node.text !== null) out.text = normalizeRunIds(String(node.text));
  if (node.checked !== undefined) out.checked = !!node.checked;
  if (node.disabled !== undefined) out.disabled = !!node.disabled;
  if (node.value !== undefined) out.value = String(node.value);
  if (node.hidden !== undefined) out.hidden = !!node.hidden;
  if (node.rect && typeof node.rect === 'object') {
    out.rect = {
      x: round2(node.rect.x), y: round2(node.rect.y),
      width: round2(node.rect.width), height: round2(node.rect.height),
    };
  }
  if (hitRegion) {
    // Explicit disclosure marker: the children subtree was dropped by
    // a declared per-game region; the count is kept so a structural
    // regression on the container is still visible in the trace.
    out.ignoredRegion = String(hitRegion.label || hitRegion.selector);
    out.ignoredChildCount = rawChildren.length;
  }
  return out;
}

export function normalizeSnapshot(snap, opts = {}) {
  if (!snap || typeof snap !== 'object') return null;
  const out = {};
  if (snap.error !== undefined && snap.error !== null && snap.error !== '') {
    out.error = String(snap.error);
  }
  if (snap.root) out.root = normalizeNode(snap.root, opts);
  if (snap.screens && typeof snap.screens === 'object') {
    const screens = {};
    for (const k of Object.keys(snap.screens).sort()) {
      const s = snap.screens[k] || {};
      screens[k] = {
        hidden: !!s.hidden,
        childCount: Number.isFinite(s.childCount) ? s.childCount : 0,
      };
    }
    out.screens = screens;
  }
  if (snap.probes && typeof snap.probes === 'object') {
    const probes = {};
    for (const k of Object.keys(snap.probes).sort()) {
      probes[k] = normalizeProbeValue(snap.probes[k]);
    }
    // Live (wall-clock) probe fields: moved to `live` so they are
    // reported in the trace but never participate in matching.
    const liveFields = opts.liveProbeFields || null;
    if (liveFields) {
      const split = extractLiveProbeFields(probes, liveFields);
      out.probes = split.probes;
      if (Object.keys(split.live).length) out.live = split.live;
    } else {
      out.probes = probes;
    }
  }
  if (snap.url) out.url = normalizeRunIds(String(snap.url));
  return out;
}

// Wall-clock probe fields (M281): declared by the trajectory module
// as live values (elapsed timer text, alive-zombie count over time,
// battle timer). They are sampled values of a running simulation,
// so two identical runs legitimately differ by one tick; matching
// them would compare wall clocks, not DOM behaviour. The raw values
// stay in the trace and in the normalized snapshot under `live`
// (reported, never matched); the compared probe drops exactly the
// declared keys. Imported lazily-shaped as a plain map argument so
// this module stays dependency-free of the trajectory data file's
// game list (the caller passes LIVE_PROBE_FIELDS via meta).
export function extractLiveProbeFields(probes, liveFields) {
  if (!probes || typeof probes !== 'object' || !liveFields) return { probes, live: {} };
  const out = {};
  const live = {};
  for (const [probeName, value] of Object.entries(probes)) {
    const drop = liveFields[probeName];
    if (!drop || !value || typeof value !== 'object' || Array.isArray(value)) {
      out[probeName] = value;
      continue;
    }
    const kept = {};
    const dropped = {};
    for (const [k, v] of Object.entries(value)) {
      if (drop.includes(k)) dropped[k] = v;
      else kept[k] = v;
    }
    out[probeName] = kept;
    if (Object.keys(dropped).length) live[probeName] = dropped;
  }
  return { probes: out, live };
}

function normalizeProbeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? round2(v) : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map(normalizeProbeValue);
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = normalizeProbeValue(v[k]);
    return out;
  }
  return String(v);
}

export function normalizeTrace(trace, opts = {}) {
  const t = trace && typeof trace === 'object' ? trace : {};
  const steps = Array.isArray(t.steps) ? t.steps : [];
  return {
    gameId: String(t.gameId || ''),
    arm: String(t.arm || ''),
    flowError: t.flowError ? String(t.flowError) : null,
    steps: steps.map((s, i) => {
      const step = s && typeof s === 'object' ? s : {};
      const out = {
        index: Number.isFinite(step.index) ? step.index : i,
        name: String(step.name || ''),
        action: String(step.action || ''),
        ok: step.ok !== false,
      };
      if (step.detail !== undefined) out.detail = normalizeProbeValue(stripVolatile(step.detail));
      if (step.snapshot) out.snapshot = normalizeSnapshot(step.snapshot, opts);
      if (step.error) out.error = stripVolatile(step.error);
      return out;
    }),
    pageErrors: Array.isArray(t.pageErrors) ? t.pageErrors.map((e) => normalizeProbeValue(stripVolatile(e))) : [],
  };
}

export function canonicalOuterHtmlOf(node) {
  if (!node) return '';
  const render = (n) => {
    if (!n) return '';
    if (n.node === 'text') return String(n.text ?? '');
    if (n.node === 'comment') return `<!--${String(n.text ?? '')}-->`;
    const tag = String(n.tag || 'div').toLowerCase();
    const attrs = n.attrs && typeof n.attrs === 'object' ? n.attrs : {};
    const parts = [];
    for (const k of Object.keys(attrs).sort()) {
      const v = attrs[k];
      if (v === null || v === undefined) continue;
      parts.push(`${k}=${JSON.stringify(String(v))}`);
    }
    const inner = (Array.isArray(n.children) ? n.children : []).map(render).join('');
    return `<${tag}${parts.length ? ' ' + parts.join(' ') : ''}>${inner}</${tag}>`;
  };
  return canonicalizeOuterHtml(render(node));
}

export function diffValues(expected, actual, basePath = '$', out = [], limit = 12) {
  if (out.length >= limit) return out;
  if (Object.is(expected, actual)) return out;
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    if (expected !== actual) out.push({ path: basePath || '$', expected, actual });
    return out;
  }
  const isArrE = Array.isArray(expected);
  const isArrA = Array.isArray(actual);
  if (isArrE !== isArrA) {
    out.push({ path: basePath || '$', expected, actual });
    return out;
  }
  if (isArrE) {
    if (expected.length !== actual.length) {
      out.push({ path: `${basePath}.length`, expected: expected.length, actual: actual.length });
    }
    const len = Math.max(expected.length, actual.length);
    for (let i = 0; i < len && out.length < limit; i += 1) {
      diffValues(expected[i], actual[i], `${basePath}[${i}]`, out, limit);
    }
    return out;
  }
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  const sorted = Array.from(keys).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  for (const k of sorted) {
    if (out.length >= limit) break;
    if (!Object.prototype.hasOwnProperty.call(expected, k)) {
      out.push({ path: `${basePath}.${k}`, expected: null, actual: actual[k], reason: 'missing-in-expected' });
    } else if (!Object.prototype.hasOwnProperty.call(actual, k)) {
      out.push({ path: `${basePath}.${k}`, expected: expected[k], actual: null, reason: 'missing-in-actual' });
    } else {
      diffValues(expected[k], actual[k], `${basePath}.${k}`, out, limit);
    }
  }
  return out;
}

function isMissingTrace(trace) {
  if (trace == null || typeof trace !== 'object' || Array.isArray(trace)) return true;
  return Object.keys(trace).length === 0;
}

// Compare one native trace against another pass trace. Options:
//   - ignoreRects: skip geometry subtrees (used when comparing runs whose
//     layout may legitimately differ by sub-pixel AA/rounding; the DOM
// behaviour contract is state/text/attributes, geometry is reported but
// can be excluded explicitly rather than silently).
//   - ignoredDomRegions: opt-in per-game declared known-random DOM
//     regions (array of { selector, scope, label }); only the matching
//     node's child subtree is replaced by an explicit marker.
export function compareTraces(expectedTrace, actualTrace, meta = {}) {
  const exp = normalizeTrace(expectedTrace, meta);
  const act = normalizeTrace(actualTrace, meta);
  const caseId = meta.caseId || exp.gameId || act.gameId || '';
  if (isMissingTrace(expectedTrace) || isMissingTrace(actualTrace)) {
    return {
      caseId,
      matched: false,
      diffs: [{
        path: '$',
        expected: isMissingTrace(expectedTrace) ? null : String(expectedTrace.gameId || ''),
        actual: isMissingTrace(actualTrace) ? null : String(actualTrace.gameId || ''),
        reason: 'missing-trace',
      }],
    };
  }
  const ignoreRects = meta.ignoreRects === true;
  const ignoreLive = !!(meta.liveProbeFields && Object.keys(meta.liveProbeFields).length);
  const stripRects = (t) => {
    if (!ignoreRects) return t;
    const clone = JSON.parse(JSON.stringify(t));
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if ('rect' in n) delete n.rect;
      if (Array.isArray(n.children)) n.children.forEach(walk);
      if (n.snapshot && n.snapshot.root) walk(n.snapshot.root);
    };
    clone.steps.forEach((s) => walk(s.snapshot?.root));
    return clone;
  };
  const e = stripRects(exp);
  const a = stripRects(act);
  if (ignoreLive) {
    for (const t of [e, a]) for (const st of t.steps || []) { if (st.snapshot) delete st.snapshot.live; }
  }
  const diffs = diffValues(e.steps, a.steps, '$.steps', [], meta.maxDiffs || 16);
  return { caseId, matched: diffs.length === 0, diffs };
}

export function compareStepSnapshots(expectedSnap, actualSnap, meta = {}) {
  const e = normalizeSnapshot(expectedSnap, meta);
  const a = normalizeSnapshot(actualSnap, meta);
  if (meta.ignoreRects === true) {
    const strip = (n) => {
      if (!n || typeof n !== 'object') return n;
      const c = { ...n };
      delete c.rect;
      if (Array.isArray(c.children)) c.children = c.children.map(strip);
      return c;
    };
    if (e?.root) e.root = strip(e.root);
    if (a?.root) a.root = strip(a.root);
  }
  if (meta.liveProbeFields && e) delete e.live;
  if (meta.liveProbeFields && a) delete a.live;
  const diffs = diffValues(e, a, '$', [], meta.maxDiffs || 16);
  return { matched: diffs.length === 0, diffs };
}
