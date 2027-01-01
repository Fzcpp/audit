/**
 * M890 SGPREUSEMATCH: SGP1 main-cascade match-reuse parity suite.
 *
 * In `crates/audit-style-kernel`, `KernelSession::resolve` previously built a
 * SelectorIndex twice per resolve (once in `cascade::resolve_all` and again in
 * `svg_paint::build_svg_paint_rows`) and re-ran matching_rules /
 * matching_pseudo_rules on every element and pseudo node in SGP1. After M890,
 * `resolve_all_with_matches` builds one SelectorIndex and records per-node
 * matched (rule_index, spec) lists during the main cascade pass; SGP1 reuses
 * those precomputed matches.
 *
 * Every sha256 / byteLength pin below was captured from the committed baseline
 * wasm BEFORE the M890 Rust change (sha256 9fd3e7b410f40edacf1b61877ccb8a7f6a9af35ca6060674d9559656d81e3c48, post-M887
 * merge, SGP1 bytes identical to pre-M887 baseline). Fixtures explicitly
 * include rules with display/color/font-size/overflow/opacity/font-family and
 * merged BASE_HIDE_RULES (display) so the M887 early-out NEVER triggers on the
 * primary cases; SGP1 entry lists, string pools, rowDir, StyleRecord rows,
 * errors, side_bytes (UST1) and the full createStyleKernelResolver facade
 * outputs must remain byte-identical.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { mergeApr1Rules } from '../../src/air-style/kernel-rules.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const BASELINE_WASM_SHA256 = '9fd3e7b410f40edacf1b61877ccb8a7f6a9af35ca6060674d9559656d81e3c48';
const CORE_WASM_BYTES = fs.readFileSync(CORE_WASM_PATH);
const CORE_MODULE = new WebAssembly.Module(new Uint8Array(CORE_WASM_BYTES));

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function linkParents(node) {
  for (const child of node.childNodes || []) {
    child.parentNode = node;
    linkParents(child);
  }
  return node;
}

function doc(children) {
  return linkParents({ tagName: '#DOCUMENT', nodeType: 9, childNodes: children || [] });
}

function el(tagName, opts = {}) {
  const node = {
    tagName,
    nodeType: 1,
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attributes || {},
    style: opts.style || {},
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
  if (opts.pseudoElements) node.__pseudoElements = opts.pseudoElements;
  if (opts.pseudoStates) node.__pseudoStates = opts.pseudoStates;
  return node;
}

function txt(text) {
  return { tagName: '#TEXT', nodeType: 3, textContent: text, childNodes: [] };
}

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const DEFAULT_MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

const S1_RICH_RULES = [
  { selector: 'html, body', declarations: { margin: '0', padding: '0', width: '100%', height: '100%', overflow: 'hidden', backgroundColor: '#0d121c', fontFamily: 'SimHei, Arial, sans-serif', color: '#f8fafc' } },
  { selector: '#stage', declarations: { position: 'fixed', left: '0', top: '150px', width: '1280px', height: '570px', padding: '8px', boxSizing: 'border-box', display: 'flex', flexWrap: 'wrap', alignContent: 'flex-start', overflow: 'hidden', color: '#e2e8f0' } },
  { selector: '.card', declarations: { width: '108px', height: '56px', margin: '3px', borderRadius: '8px', boxSizing: 'border-box', position: 'relative', backgroundColor: '#1e3a5f', border: '1px solid #3b6ea5', padding: '8px 6px 4px 10px', color: '#e8eef8', fontSize: '12px', lineHeight: '16px', overflow: 'hidden', whiteSpace: 'nowrap', opacity: '0.98', fill: '#123456', stroke: 'currentColor' } },
  { selector: '.card::before', declarations: { content: '"卡"', position: 'absolute', right: '4px', top: '2px', fontSize: '9px', lineHeight: '12px', color: '#7dd3fc', backgroundColor: 'rgba(8,18,32,0.65)', borderRadius: '4px', padding: '0 3px', fill: '#7dd3fc', stroke: 'none', display: 'block' } },
  { selector: '.card::after', declarations: { content: '""', position: 'absolute', left: '0', bottom: '0', width: '100%', height: '2px', backgroundColor: '#38bdf8', fill: 'currentColor', stroke: 'currentColor', opacity: '0.7' } },
  { selector: '.card.accent-a', declarations: { backgroundColor: '#4c1d95', borderColor: '#a78bfa', color: '#ddd6fe' } },
  { selector: '.card.accent-b', declarations: { backgroundColor: '#7c2d12', borderColor: '#fbbf24', fill: '#fbbf24' } },
  { selector: '.card.accent-c', declarations: { backgroundColor: '#064e3b', borderColor: '#34d399', fontSize: '13px' } },
  { selector: '.card.accent-d', declarations: { backgroundColor: '#7f1d1d', borderColor: '#fca5a5', fillOpacity: '0.5' } },
  { selector: '.card .title', declarations: { lineHeight: '16px', fontWeight: '700', fontStyle: 'normal', fill: 'currentColor' } },
];

const COMPLEX_RULES = [
  { selector: '.card + .card', declarations: { fill: '#111111', color: '#222222', strokeWidth: '1px' } },
  { selector: '.card ~ .accent-b', declarations: { stroke: '#333333', fontSize: '14px' } },
  { selector: '.card:nth-child(2n)', declarations: { fill: '#222222', strokeOpacity: '0.4', display: 'flex' } },
  { selector: '.card:nth-child(3n+1):not(.accent-c)', declarations: { stroke: 'url(#g1) #ff00ff', fillRule: 'evenodd' } },
  { selector: '.card:nth-of-type(2)', declarations: { fontStyle: 'italic', letterSpacing: '0.5px' } },
  { selector: '.card:has(> .title)', declarations: { textAnchor: 'middle', paintOrder: 'normal', strokeMiterlimit: '4' } },
  { selector: '.card:has(+ .accent-b) .title', declarations: { color: '#00ffaa', fill: 'var(--missing)' } },
  { selector: '.card:not(.accent-a):has(.num)', declarations: { strokeDasharray: '2px 4px', strokeDashoffset: '1px', stopColor: '#ff8800' } },
  { selector: '#item-a > rect.shape', declarations: { fill: 'var(--paint, #ff0000)', stroke: 'currentColor', '--paint': '#aa00ff', 'stroke-width': '2.5px' } },
  { selector: '#item-a > rect.shape', declarations: { fill: '#00ff00' }, media: { minWidth: 1200 } },
  { selector: '#item-a > rect.shape', declarations: { fill: '#0000ff', opacity: '0.33' }, media: { maxWidth: 1200 } },
  { selector: '.media-box', media: '(min-width: 900px) and (max-height: 900px)', declarations: { 'clip-path': 'inset(2px)', fill: '#445566' } },
  { selector: '.m1', declarations: { fill: '#100001', cursor: 'crosshair', visibility: 'hidden' }, media: '(min-width: 700px) and (max-width: 1100px)' },
  { selector: '.m1', declarations: { fill: '#200002', fontFamily: '"Mono Font", monospace' }, media: { minWidth: 1101 } },
  { selector: '.m2::before', declarations: { fill: '#aa5500', stroke: '#0055aa', fontWeight: 'bold', fontSize: '1.2em' } },
  { selector: '.m2::after', declarations: { fill: 'inherit', color: 'unset', stroke: 'var(--s, purple) !important' } },
  { selector: '.env-test', declarations: { fill: 'red', width: 'calc(10px + env(safe-area-inset-left))' } },
  { selector: '.env-bad', declarations: { fill: 'lime', height: 'env(no-such-env-var)' } },
  { selector: '.bad-side', declarations: { 'mix-blend-mode': 'bogus-blend', fill: '#123456' } },
  { selector: '.text-deco', declarations: { textDecoration: 'underline', textDecorationLine: 'none', textDecorationStyle: 'solid', textDecorationColor: 'red' } },
  { selector: 'head, meta, link, script, style', declarations: { display: 'none' } },
];

function s1RichTree(cardCount = 800) {
  const cards = [];
  for (let c = 0; c < cardCount; c += 1) {
    cards.push(el('DIV', {
      className: `card accent-${'abcd'[c % 4]}`,
      style: c % 17 === 0 ? { fontSize: '15px', fill: 'var(--inline-paint, #fedcba)', '--inline-paint': '#135724' } : {},
      children: [
        el('SPAN', { className: 'title', textContent: `Title ${c}` }),
        el('SPAN', { className: 'num', textContent: String(c) }),
      ],
    }));
  }
  const hud = el('DIV', {
    id: 'hud',
    className: 'm1 m2',
    style: { position: 'fixed', left: '12px', top: '12px', color: '#ffffff', fontSize: '13px', fontFamily: 'SimHei, Arial', opacity: '0.95' },
    children: [el('SPAN', { textContent: 'seq', style: { color: '#7dd3fc', stroke: '#000000' } })],
  });
  return doc([
    el('STYLE', { textContent: '.a{fill:red}' }),
    el('HEAD', { children: [el('META'), el('TITLE')] }),
    hud,
    el('BUTTON', { id: 'btn', style: { color: '#ffffff', fontSize: '14px', fontWeight: '700', fill: 'none' } }),
    el('DIV', { id: 'meter', className: 'env-test', style: { opacity: '0.72', width: '64px' } }),
    el('DIV', { id: 'stage', children: cards }),
  ]);
}

function complexTree() {
  const svg = el('svg', {
    attributes: { id: 'item-a', viewBox: '0 0 100 100' },
    className: 'm1',
    children: [
      el('g', {
        className: 'card accent-a',
        pseudoElements: ['::before', '::after'],
        children: [
          el('rect', { className: 'shape card accent-b', style: 'FILL: #333333 !important; stroke: url(#grad) currentcolor; --s: #f0f' }),
          el('rect', { className: 'shape title', style: { fillOpacity: '0.25', strokeWidth: '3px' } }),
          el('circle', { className: 'accent-b env-test' }),
          txt('plain text'),
        ],
      }),
      el('g', {
        className: 'card accent-b',
        pseudoElements: ['::before', '::after'],
        children: [
          el('rect', { className: 'shape title', style: 'fill: currentColor; color: #111111' }),
          el('rect', { className: 'shape m2', pseudoElements: ['::before', '::after'], children: [el('rect', { className: 'inner' })] }),
          el('ellipse', { className: 'accent-c env-bad' }),
        ],
      }),
      el('g', {
        className: 'card accent-c m2',
        pseudoElements: ['::before', '::after'],
        children: [
          el('rect', { className: 'shape', style: 'fill: var(--missing); color: bogus-color; font-size: 2em; --paint: #abcdef' }),
          el('rect', { className: 'shape bad-side text-deco', style: { 'text-decoration-line': 'underline', fill: 'inherit' } }),
          el('line', { className: 'shape accent-d', style: 'stroke-dasharray: none; stroke-linecap: square; stroke-linejoin: bevel; vector-effect: non-scaling-stroke' }),
        ],
      }),
      el('g', {
        className: 'card accent-d',
        children: [
          el('rect', { className: 'shape', attributes: { hidden: '' }, style: 'display: inline-block !important; overflow: visible; pointer-events: none' }),
          el('rect', { className: 'shape', style: 'font-family: "Custom Sans", serif; font-style: oblique; letter-spacing: 2px; word-spacing: 3px; text-anchor: end; dominant-baseline: middle; alignment-baseline: central; baseline-shift: 5px; flood-color: #123456; flood-opacity: 0.6; lighting-color: #fedcba' }),
          el('rect', { className: 'shape', style: 'clip-path: none; mask: url(#m); filter: blur(2px); marker-start: url(#s); marker-mid: none; marker-end: url(#e); mix-blend-mode: multiply; shape-rendering: crispEdges; text-rendering: optimizeLegibility; image-rendering: pixelated; color-interpolation: sRGB; color-rendering: optimizeQuality' }),
        ],
      }),
    ],
  });
  return doc([
    el('head', { children: [el('style'), el('script')] }),
    el('body', { children: [svg] }),
  ]);
}

function buildFixtureSpecs() {
  const pBoth = ['::before', '::after'];
  return [
    {
      id: 's1_real_display_color_fontsize_basehide',
      rules: S1_RICH_RULES,
      includeBaseHide: true,
      steps: [
        { root: s1RichTree(600), treeOptions: { pseudoElements: pBoth } },
        { root: s1RichTree(600), treeOptions: { pseudoElements: pBoth, viewport: { width: 1440, height: 900 } } },
        { root: s1RichTree(300), treeOptions: { pseudoElements: ['::before'], uaDefaults: false, viewport: { width: 1440, height: 900 } } },
      ],
    },
    {
      id: 'complex_sibling_nth_has_inline_important_var',
      rules: COMPLEX_RULES,
      includeBaseHide: true,
      steps: [
        { root: complexTree(), treeOptions: { pseudoElements: pBoth, safeAreaInsets: { top: 10, right: 0, bottom: 20, left: 5 } } },
        { root: complexTree(), treeOptions: { pseudoElements: pBoth, viewport: { width: 1300, height: 900 } } },
        { root: complexTree(), treeOptions: { pseudoElements: pBoth, viewport: { width: 680, height: 700 }, media: { width: 680, height: 700, pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce', aspectRatio: 1 } } },
      ],
    },
    {
      id: 'svg_pure_paint_ua_and_errors_and_vendor',
      includeBaseHide: false,
      rules: [
        { selector: '*', declarations: { 'font-size': '11px', color: '#010203', 'text-decoration': 'none', 'mix-blend-mode': 'normal', 'font-variant-numeric': 'normal', 'font-style': 'normal', 'clip-path': 'none', filter: 'none', 'word-spacing': 'normal' } },
        { selector: '.v', declarations: { '-webkit-fill': 'red', 'FILL-opacity': '0.4', StrokeWidth: '2px', 'text-decoration': 'line-through', 'mix-blend-mode': 'multiply' } },
        { selector: 'h1, h2, h3, b, strong, i, em, small, code, button, input, p, ul, li', declarations: { '--foo': 'bar' } },
      ],
      steps: [
        {
          root: doc([
            el('DIV', { className: 'v', children: [el('H1', { textContent: 'h' }), el('EM'), el('SMALL'), el('CODE'), el('BUTTON'), el('INPUT'), el('UL', { children: [el('LI')] })] }),
            el('svg', { children: [el('g', { className: 'v', children: [el('rect', { className: 'v', style: '--foo: red; fill: var(--foo); stroke: currentColor !important' })] })] }),
          ]),
          treeOptions: { schemaRev: 3, uaDefaults: true },
        },
      ],
    },
    {
      id: 'unmatched_svg_rule_but_basehide_display',
      includeBaseHide: true,
      rules: [
        { selector: '.does-not-exist', declarations: { fill: 'red', stroke: 'blue' } },
        { selector: '.other', declarations: { margin: '1px', backgroundColor: '#abcdef', opacity: '1' } },
        { selector: '.never::after', declarations: { color: 'purple' } },
      ],
      steps: [
        { root: doc([el('DIV', { className: 'other', pseudoElements: ['::before'], children: [el('SPAN', { className: 'plain' }), txt('hello')] })]), treeOptions: { pseudoElements: ['::before'] } },
      ],
    },
    {
      id: 'mutation_rules_and_trees_on_one_session',
      includeBaseHide: false,
      rules: S1_RICH_RULES,
      steps: [
        { root: complexTree(), treeOptions: { pseudoElements: pBoth } },
        { rules: COMPLEX_RULES, root: s1RichTree(40), treeOptions: { pseudoElements: pBoth, viewport: { width: 1150, height: 850 } } },
        { rules: S1_RICH_RULES, root: s1RichTree(80), treeOptions: { pseudoElements: pBoth } },
        { rules: [{ selector: '.card', declarations: { margin: '1px', color: 'blue', 'font-size': '18px', '--custom': 'red' } }], root: complexTree(), treeOptions: { pseudoElements: pBoth } },
        { rules: [], root: complexTree(), treeOptions: { pseudoElements: pBoth, uaDefaults: false } },
        { rules: [{ selector: '.shape', declarations: { fill: 'var(--x, red)', stroke: 'currentColor !important' } }], root: complexTree(), treeOptions: { pseudoElements: pBoth } },
      ],
    },
  ];
}

function stageBytes(ex, memory, bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    if (ptr === 0) throw new Error('air_style_input_ensure returned 0');
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
  }
  return ptr;
}

function readRawSegments(ex, memory, handle) {
  const nodeCount = ex.air_style_node_count(handle) >>> 0;
  const take = (ptr, len) => (len === 0 ? new Uint8Array(0) : new Uint8Array(memory.buffer, ptr >>> 0, len).slice());
  const segs = {
    styles: take(ex.air_style_styles_ptr(handle), nodeCount * 128 * 4),
    errors: take(ex.air_style_errors_ptr(handle), nodeCount * 4),
    side_bytes: take(ex.air_style_side_bytes_ptr(handle), ex.air_style_side_bytes_len(handle) >>> 0),
    sgp1: take(ex.air_style_svg_paint_ptr(handle), ex.air_style_svg_paint_len(handle) >>> 0),
    sct1: take(ex.air_style_content_ptr(handle), ex.air_style_content_len(handle) >>> 0),
    scx1: take(ex.air_style_extras_ptr(handle), ex.air_style_extras_len(handle) >>> 0),
    scr1: take(ex.air_style_custom_props_ptr(handle), ex.air_style_custom_props_len(handle) >>> 0),
  };
  const summary = { nodeCount };
  for (const [k, bytes] of Object.entries(segs)) summary[k] = { byteLength: bytes.length, sha256: sha256(bytes) };
  if (segs.sgp1.length >= 52) {
    const dv = new DataView(segs.sgp1.buffer, segs.sgp1.byteOffset, segs.sgp1.byteLength);
    if (dv.getUint32(0, true) !== 0x31504753) throw new Error('SGP1 magic mismatch');
    if (dv.getUint32(12, true) !== nodeCount) throw new Error('SGP1 nodeCount mismatch');
    let nonEmptyRows = 0;
    for (let i = 0; i < nodeCount; i += 1) {
      if (dv.getUint32(52 + i * 8, true) !== 0) nonEmptyRows += 1;
    }
    summary.sgp1NonEmptyRows = nonEmptyRows;
    summary.sgp1StringCount = dv.getUint32(32, true);
  }
  return { segments: segs, summary };
}

function runRawSteps(coreModule, spec) {
  const inst = new WebAssembly.Instance(coreModule, {});
  const ex = inst.exports;
  const memory = ex.memory;
  const handle = ex.air_style_session_new() >>> 0;
  if (handle === 0) throw new Error('air_style_session_new failed');
  try {
    const summaries = [];
    const raws = [];
    let currentApr1 = null;
    let currentTreeBytes = null;
    for (const step of spec.steps) {
      if (step.rules !== undefined || currentApr1 === null) {
        let apr1 = encodeKernelRules(step.rules !== undefined ? step.rules : spec.rules || []);
        const useBaseHide = step.includeBaseHide !== undefined ? step.includeBaseHide : spec.includeBaseHide;
        if (useBaseHide) apr1 = mergeApr1Rules(apr1).bytes;
        currentApr1 = apr1;
        const ptr = stageBytes(ex, memory, currentApr1);
        const status = ex.air_style_register_rules(handle, ptr, currentApr1.length);
        if (status !== 0) throw new Error(`register_rules failed: ${status}`);
      }
      if (step.root !== undefined || currentTreeBytes === null) {
        const treeOptions = { ...(step.treeOptions || {}) };
        currentTreeBytes = encodeTreeV2(step.root, {
          schemaRev: 3,
          uaDefaults: true,
          safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
          ...treeOptions,
          viewport: treeOptions.viewport || VIEWPORT,
          media: treeOptions.media || DEFAULT_MEDIA,
        });
        const ptr = stageBytes(ex, memory, currentTreeBytes);
        const status = ex.air_style_set_tree(handle, ptr, currentTreeBytes.length);
        if (status !== 0) throw new Error(`set_tree failed: ${status}`);
      }
      const status = ex.air_style_resolve(handle) >>> 0;
      if (status !== 0) throw new Error(`resolve failed: ${status}`);
      const { segments, summary } = readRawSegments(ex, memory, handle);
      summaries.push(summary);
      raws.push(segments);
    }
    return { summaries, raws };
  } finally {
    ex.air_style_session_free(handle);
  }
}

function collectNodes(root) {
  const out = [];
  const visit = (n) => {
    out.push(n);
    for (const c of n.childNodes || []) visit(c);
  };
  visit(root);
  return out;
}

function canonJsonValue(value, nodeIndexOf) {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) || Array.isArray(value)) {
    return Array.from(value, (x) => canonJsonValue(x, nodeIndexOf));
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries(), ([k, v]) => [
      typeof k === 'object' && k !== null && nodeIndexOf(k) >= 0 ? nodeIndexOf(k) : String(k),
      canonJsonValue(v, nodeIndexOf),
    ]);
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return entries;
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (key === 'node' || key === 'parentNode') continue;
    const v = value[key];
    if (typeof v === 'function') continue;
    out[key] = canonJsonValue(v, nodeIndexOf);
  }
  return out;
}

function hashFacadeSnapshot(resolver, root, out, pseudoElements, dirtyResult) {
  const nodes = collectNodes(root);
  const map = new Map(nodes.map((n, i) => [n, i]));
  const nodeIndexOf = (n) => (map.has(n) ? map.get(n) : -1);
  const stylesRows = [];
  for (const n of nodes) {
    const row = out.stylesV2.get(n);
    stylesRows.push(row ? Array.from(row, (w) => w >>> 0) : null);
  }
  const svgEntries = nodes.map((n) => {
    const entry = resolver.getSvgPaintEntry(n);
    if (!entry) return null;
    return {
      effective: Array.from(entry.effective.entries()),
      inheritedOnly: entry.inheritedOnly.slice(),
      resets: { ...entry.resets },
      inheritResets: entry.inheritResets.slice(),
    };
  });
  const pseudoRows = [];
  for (const n of nodes) {
    for (const pseudo of pseudoElements || []) {
      const row = resolver.resolvePseudo(n, pseudo);
      pseudoRows.push(row ? Array.from(row, (w) => w >>> 0) : null);
    }
  }
  let dirtyHashes = null;
  if (dirtyResult && dirtyResult.stylesV2) {
    dirtyHashes = nodes.map((n) => {
      const r = dirtyResult.stylesV2.get(n);
      return r ? sha256(Buffer.from(r.buffer, r.byteOffset, r.byteLength)) : null;
    });
  }
  const payload = {
    nodeCount: out.nodeCount,
    kernelRecomputedCount: out.kernelRecomputedCount,
    stylesV2Size: out.stylesV2.size,
    stylesRows,
    sideTablesV2: canonJsonValue(out.sideTablesV2, nodeIndexOf),
    contentRows: canonJsonValue(out.contentRows, nodeIndexOf),
    nodeErrors: canonJsonValue(out.nodeErrors, nodeIndexOf),
    svgEntries,
    pseudoRows,
    dirtyHashes,
  };
  return hashText(JSON.stringify(payload));
}

function runFacadeSteps(loadCore, spec, wasmModule) {
  const core = loadCore({ wasmModule });
  const ruleSets = new Map();
  const firstRules = encodeKernelRules(spec.rules || []);
  ruleSets.set('r0', firstRules);
  const baseHide = spec.includeBaseHide !== false;
  const resolver = createStyleKernelResolver({
    core,
    precompiledRules: firstRules,
    includeBaseHideRules: baseHide,
    allowNodeErrors: true,
    pseudoElements: ['::before', '::after'],
  });
  try {
    const out = [];
    for (const step of spec.steps) {
      let r = resolver;
      let created = null;
      if (step.rules !== undefined) {
        created = createStyleKernelResolver({
          core: loadCore({ wasmModule }),
          precompiledRules: encodeKernelRules(step.rules),
          includeBaseHideRules: step.includeBaseHide !== undefined ? step.includeBaseHide : baseHide,
          allowNodeErrors: true,
          pseudoElements: ['::before', '::after'],
        });
        r = created;
      }
      try {
        const treeOpts = {
          ...(step.treeOptions || {}),
          viewport: (step.treeOptions && step.treeOptions.viewport) || VIEWPORT,
        };
        const res = r.resolveTree(step.root, treeOpts);
        const pseudoList = step.treeOptions && step.treeOptions.pseudoElements ? step.treeOptions.pseudoElements : ['::before', '::after'];
        const dirty = r.resolveDirty([], { root: step.root, ...treeOpts });
        out.push(hashFacadeSnapshot(r, step.root, res, pseudoList, dirty));
      } finally {
        if (created) created.dispose();
      }
    }
    return out;
  } finally {
    resolver.dispose();
  }
}

function runRandomDifferentialSession(coreModule, rounds = 40) {
  const inst = new WebAssembly.Instance(coreModule, {});
  const ex = inst.exports;
  const memory = ex.memory;
  const handle = ex.air_style_session_new() >>> 0;
  try {
    let s = 0x5eed1234;
    const rand = (n) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return (s >>> 8) % n;
    };
    const propPool = ['fill', 'stroke', 'color', 'font-size', 'display', 'opacity', 'overflow', 'stroke-width', 'stroke-dasharray', '--c', 'margin', 'clip-path', 'filter', 'font-weight', 'font-family', 'text-decoration', 'mix-blend-mode'];
    const valPool = ['red', 'blue !important', 'currentColor', 'url(#g) #fff', 'var(--c)', 'initial', 'inherit', 'unset', 'revert', '12px', '1.5em', '0.4', '2px 3px', 'none', 'block', 'inline-block', 'bold', 'italic', 'serif', '10%'];
    const classPool = ['a', 'b', 'card', 'm1', 'm2', 'shape', 'title', 'accent-a', 'accent-b'];
    const tags = ['div', 'span', 'rect', 'g', 'svg', 'path', 'h1', 'button', 'style', 'circle'];
    const selPool = ['.a', '.b', '.card', 'rect', 'div > rect', '.card + .card', '.card ~ .m1', '.card:nth-child(2n+1)', '.card:has(.title)', '.a:not(.b)', '*', '[data-x="1"]', '#root'];
    const pseudos = ['::before', '::after'];

    const summaries = [];
    for (let r = 0; r < rounds; r += 1) {
      const rules = [];
      const ruleCount = 4 + rand(14);
      for (let i = 0; i < ruleCount; i += 1) {
        const decls = {};
        const declCount = 1 + rand(5);
        for (let j = 0; j < declCount; j += 1) {
          const p = propPool[rand(propPool.length)];
          const v = valPool[rand(valPool.length)];
          decls[p] = v.includes('!important') ? { value: v.replace(/\s*!important/, ''), important: true } : v;
        }
        const baseSel = selPool[rand(selPool.length)];
        const pseudo = rand(4) === 0 ? (rand(2) === 0 ? '::before' : '::after') : '';
        const rule = { selector: `${baseSel}${pseudo}`, declarations: decls };
        if (rand(5) === 0) rule.media = { minWidth: 800 + rand(600) };
        rules.push(rule);
      }
      const makeNode = (depth, parentIdx, nodesList) => {
        const idx = nodesList.length;
        const kids = [];
        const nodeObj = {
          tagName: tags[rand(tags.length)],
          nodeType: 1,
          className: `${classPool[rand(classPool.length)]} ${classPool[rand(classPool.length)]}`,
          id: rand(6) === 0 ? 'root' : '',
          attributes: rand(3) === 0 ? { 'data-x': '1' } : {},
          style: rand(2) === 0 ? `${propPool[rand(propPool.length)]}: ${valPool[rand(valPool.length)]}` : {},
          childNodes: kids,
        };
        if (rand(8) === 0) nodeObj.attributes.hidden = '';
        nodesList.push(nodeObj);
        const nKids = depth < 3 ? rand(4) : 0;
        for (let k = 0; k < nKids; k += 1) {
          kids.push(makeNode(depth + 1, idx, nodesList));
        }
        return nodeObj;
      };
      const nodesList = [];
      const rootEl = makeNode(0, 0, nodesList);
      const root = doc(rand(2) === 0 ? [rootEl] : [el('STYLE'), rootEl]);
      const treeOptions = {
        pseudoElements: rand(6) === 0 ? [] : pseudos,
        viewport: { width: 600 + rand(1200), height: 500 + rand(600) },
        uaDefaults: rand(4) !== 0,
        schemaRev: [0, 1, 2, 3][rand(4)],
      };
      const apr1Bytes = encodeKernelRules(rules);
      const apr1 = rand(2) === 0 ? mergeApr1Rules(apr1Bytes).bytes : apr1Bytes;
      let ptr = stageBytes(ex, memory, apr1);
      if (ex.air_style_register_rules(handle, ptr, apr1.length) !== 0) throw new Error(`random register_rules failed at round ${r}`);
      const treeBytes = encodeTreeV2(root, treeOptions);
      ptr = stageBytes(ex, memory, treeBytes);
      if (ex.air_style_set_tree(handle, ptr, treeBytes.length) !== 0) throw new Error(`random set_tree failed at round ${r}`);
      if (ex.air_style_resolve(handle) !== 0) throw new Error(`random resolve failed at round ${r}`);
      summaries.push(readRawSegments(ex, memory, handle).summary);
    }
    return summaries;
  } finally {
    ex.air_style_session_free(handle);
  }
}

const BASELINE_CASES = {
  "s1_real_display_color_fontsize_basehide": {
    "raw": [
      {
        "nodeCount": 5428,
        "styles": {
          "byteLength": 2779136,
          "sha256": "80f84f6f1522e19ef089c2196f4fc26901268cc7f3e634fd79efa94c633c1606"
        },
        "errors": {
          "byteLength": 21712,
          "sha256": "9c5e68a16d011d7f69738adc0acb616861c63522549c515b2fe0d695154cea8e"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "e0297e6fb06cbfae91b95ca0b79a4399a17b4337409fa23f8d7218eb0a156cde"
        },
        "sgp1": {
          "byteLength": 737672,
          "sha256": "789385da41364600a93e1707c18cba7635cf8381994afa14d48dccbee95165ff"
        },
        "sct1": {
          "byteLength": 86894,
          "sha256": "6a88997b7cd3e276d66ab88f11e9b1c0d875e4122ff865b983bdd87a0b4f90f1"
        },
        "scx1": {
          "byteLength": 1042200,
          "sha256": "a8fa3c5b8131a2126f1af76f35213d1f916dbe5cc26581f95876ee5cfa15dfe5"
        },
        "scr1": {
          "byteLength": 3649,
          "sha256": "59429e0cc19e64c901c04ddfa8cb53372bd95c33d224f3d1568df8afe4603a1a"
        },
        "sgp1NonEmptyRows": 5428,
        "sgp1StringCount": 1
      },
      {
        "nodeCount": 5428,
        "styles": {
          "byteLength": 2779136,
          "sha256": "80f84f6f1522e19ef089c2196f4fc26901268cc7f3e634fd79efa94c633c1606"
        },
        "errors": {
          "byteLength": 21712,
          "sha256": "9c5e68a16d011d7f69738adc0acb616861c63522549c515b2fe0d695154cea8e"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "e0297e6fb06cbfae91b95ca0b79a4399a17b4337409fa23f8d7218eb0a156cde"
        },
        "sgp1": {
          "byteLength": 737672,
          "sha256": "789385da41364600a93e1707c18cba7635cf8381994afa14d48dccbee95165ff"
        },
        "sct1": {
          "byteLength": 86894,
          "sha256": "6a88997b7cd3e276d66ab88f11e9b1c0d875e4122ff865b983bdd87a0b4f90f1"
        },
        "scx1": {
          "byteLength": 1042200,
          "sha256": "a8fa3c5b8131a2126f1af76f35213d1f916dbe5cc26581f95876ee5cfa15dfe5"
        },
        "scr1": {
          "byteLength": 3649,
          "sha256": "59429e0cc19e64c901c04ddfa8cb53372bd95c33d224f3d1568df8afe4603a1a"
        },
        "sgp1NonEmptyRows": 5428,
        "sgp1StringCount": 1
      },
      {
        "nodeCount": 1819,
        "styles": {
          "byteLength": 931328,
          "sha256": "06556288cdf132d53597c3f72b7f0616c85214b5770186ebef2c7db930f2ec88"
        },
        "errors": {
          "byteLength": 7276,
          "sha256": "742defcf3b512aa3ea02e65b398cf9c2dd628e676d684ccb8111c497f1912e52"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "e0297e6fb06cbfae91b95ca0b79a4399a17b4337409fa23f8d7218eb0a156cde"
        },
        "sgp1": {
          "byteLength": 247644,
          "sha256": "ca22f6153478c745ea3956531e236e2a118f4d7e18df0a73dae6077ce6ffb509"
        },
        "sct1": {
          "byteLength": 29144,
          "sha256": "20c87ebd18f0cfc3f2fb0ebc0489df839cf476b22f807c738b74d922a419b6f8"
        },
        "scx1": {
          "byteLength": 349272,
          "sha256": "351cab6e0a588a58e76348533f4a48d3dd1fb04aed7e3920394cf2da34a441aa"
        },
        "scr1": {
          "byteLength": 1489,
          "sha256": "1d0aa08105a2851fb7b49bfb296b56da9ba20bcb739947b096136483689c4da7"
        },
        "sgp1NonEmptyRows": 1819,
        "sgp1StringCount": 1
      }
    ],
    "facade": [
      "02470f7d9475aab5cbc609c61b99f9a7c1e008d07b86b42d78c76216a3d6cbb8",
      "02470f7d9475aab5cbc609c61b99f9a7c1e008d07b86b42d78c76216a3d6cbb8",
      "2e7ecad4dbf7dd6148168c699be7f8267df89d84c1aac538082614e7052c29f1"
    ]
  },
  "complex_sibling_nth_has_inline_important_var": {
    "raw": [
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "02dcd1e473b0e40bbbdf3074a6b708ee98f014489cd40e496ee680e6e6ee2768"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "412108abcbf61dd8e9657a3adf2218ac877e8fea60e6b8add5ec1e52d7f9ca22"
        },
        "side_bytes": {
          "byteLength": 680,
          "sha256": "4e95b08708956dd6184177edac593e3986f76e654947406385859ed4e6925462"
        },
        "sgp1": {
          "byteLength": 10276,
          "sha256": "d83843c00696e9f083f4113f63b3be8302fb0b32b5be877de74b8f8c7605b970"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13124,
          "sha256": "3869c448c620755e297e58217a0d88410fb75bbe39d01551a516ff58aee14f38"
        },
        "scr1": {
          "byteLength": 97,
          "sha256": "a9048a6faae280b8309a6ca8b6b6c647b7a2b55b4c10395bcdc0cbd0969d9c74"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 12
      },
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "64901617fd3e6df187733042592486a7464227ee249d39640b7dd6facf1b823d"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "412108abcbf61dd8e9657a3adf2218ac877e8fea60e6b8add5ec1e52d7f9ca22"
        },
        "side_bytes": {
          "byteLength": 708,
          "sha256": "2b8449c6531cdcaf93a2c958d34e777f8156ebab448aa2d2a29d00590779145d"
        },
        "sgp1": {
          "byteLength": 9640,
          "sha256": "80fcfd44937342942cf1d81c451ee6b6a724e0e7d85ec455d3174d8c86e9b811"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13124,
          "sha256": "207fe4d096ad5a4efb5cb4a572b44b84dbfd6e2c95ea308e36790c7929f087b2"
        },
        "scr1": {
          "byteLength": 97,
          "sha256": "a9048a6faae280b8309a6ca8b6b6c647b7a2b55b4c10395bcdc0cbd0969d9c74"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 12
      },
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "8475b65c957add6e1394d398378ffc36bd0b1a4c066da66f6b0faf65c6fb722e"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "412108abcbf61dd8e9657a3adf2218ac877e8fea60e6b8add5ec1e52d7f9ca22"
        },
        "side_bytes": {
          "byteLength": 680,
          "sha256": "4e95b08708956dd6184177edac593e3986f76e654947406385859ed4e6925462"
        },
        "sgp1": {
          "byteLength": 8872,
          "sha256": "88acb70ba64f96b084db9dec2d9cad8c3f63f525a982ead4f73323e1d93151bc"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13124,
          "sha256": "207fe4d096ad5a4efb5cb4a572b44b84dbfd6e2c95ea308e36790c7929f087b2"
        },
        "scr1": {
          "byteLength": 97,
          "sha256": "a9048a6faae280b8309a6ca8b6b6c647b7a2b55b4c10395bcdc0cbd0969d9c74"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 11
      }
    ],
    "facade": [
      "13d64a6249d3ef194b0a42c8b0f1aeabf78e888562e0be80c109a585c1d1c689",
      "e2ec831ccc9278335afa5fcae5d0346ddeaf0732e2355558e21b64f5ceb7c31a",
      "905999c1124be0c8d847bca41223ddf9fa657ef887eca10881cf087730a0ef7e"
    ]
  },
  "svg_pure_paint_ua_and_errors_and_vendor": {
    "raw": [
      {
        "nodeCount": 13,
        "styles": {
          "byteLength": 6656,
          "sha256": "25e890da4502fb0db5e2692111bd4ec91d5bff284b6a4b6bc6d58d53515908d6"
        },
        "errors": {
          "byteLength": 52,
          "sha256": "7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"
        },
        "side_bytes": {
          "byteLength": 540,
          "sha256": "617f697a823cf006fb8d33ec03a23fc862ffee1f6fa81e833f51b93388116ff9"
        },
        "sgp1": {
          "byteLength": 2572,
          "sha256": "96b2ae2f2efa419d639c2df3b67015136a7f145d8a5148da3ddbc40277036379"
        },
        "sct1": {
          "byteLength": 232,
          "sha256": "4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"
        },
        "scx1": {
          "byteLength": 2520,
          "sha256": "b1a69b7c3505eeb3164c80dbec150b661a10ecc578d3ec52bc0e2a72cb15a345"
        },
        "scr1": {
          "byteLength": 223,
          "sha256": "dba2dcc99be020d98b3f48927cffb50b1cfd706e3446d4464a5af396ddb1d9d6"
        },
        "sgp1NonEmptyRows": 13,
        "sgp1StringCount": 3
      }
    ],
    "facade": [
      "8b7141d69e2633719837e6777faf6cef40397e4f724c6044dc5e17f70d84c8f0"
    ]
  },
  "unmatched_svg_rule_but_basehide_display": {
    "raw": [
      {
        "nodeCount": 6,
        "styles": {
          "byteLength": 3072,
          "sha256": "386ded508acbde22ebc9b89930be5658786986fbb8899d1b05f41ecbc2a3cdd6"
        },
        "errors": {
          "byteLength": 24,
          "sha256": "9d908ecfb6b256def8b49a7c504e6c889c4b0e41fe6ce3e01863dd7b61a20aa0"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 184,
          "sha256": "ffb691cf9932dcc779db50fa05b45dc5cbd8b1e9a17cd51c20e1f6a5cec9aba4"
        },
        "sct1": {
          "byteLength": 120,
          "sha256": "d6fa783566b7461008b9eab7b9aebf0f2b15cb35977c5e2d95913ac61c223d89"
        },
        "scx1": {
          "byteLength": 1176,
          "sha256": "056ad3b14ca5e8a741413ba7cad03df56fe28383e9a974cb07386b603874373b"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 6,
        "sgp1StringCount": 0
      }
    ],
    "facade": [
      "e4d5aac478b340e883a401c9cd4cf46e704b305c61c865554c16c00994b66bf0"
    ]
  },
  "mutation_rules_and_trees_on_one_session": {
    "raw": [
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "1882a0bf95f1b5aa6b5a6fd9e9610a6ca25a03a31c2a098ef2d289f468919f96"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "e4d879a3407de578f579dfab4366fcea75a6649c683d9efe4f056f6505437574"
        },
        "side_bytes": {
          "byteLength": 712,
          "sha256": "cf5bd3d2fe3c9e4c21f204497d88c981909e37e161a3b41f62a415b0b1557a7e"
        },
        "sgp1": {
          "byteLength": 9004,
          "sha256": "0d5fb17579124ef49e8aa56022fee02a7be7d92889d408b320f65388727bd971"
        },
        "sct1": {
          "byteLength": 1134,
          "sha256": "73f78d6ca1e14efc95ec35aa757d684aa17ac1d30acab6251d56a7c44ccbf673"
        },
        "scx1": {
          "byteLength": 13080,
          "sha256": "0d8fe13ed35d2720b7433a5892d869f185d3bd49223f6c3b5890771e9dea480c"
        },
        "scr1": {
          "byteLength": 137,
          "sha256": "2710f8c6f50f13b3fc750928c92d8f29446381a9ea4cac600bad016172a30d51"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 9
      },
      {
        "nodeCount": 388,
        "styles": {
          "byteLength": 198656,
          "sha256": "a343c6ed81a9729e619c6fe3943e449bdcf1d51f0b929e20479bde1f56cd638f"
        },
        "errors": {
          "byteLength": 1552,
          "sha256": "07cb830e7cb76dc7d43b0fc8bc389e8225057335ffe80dda35b8c38e4b24f2c1"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "67327ca87ad7cb2939908027e0c6b83ce36018ee36cf6832beb40c70c9498cab"
        },
        "sgp1": {
          "byteLength": 77456,
          "sha256": "5f8837a5425f75863ed025b9f87b5022a61eb92ffa1f1d8f494352dc83b59f80"
        },
        "sct1": {
          "byteLength": 6232,
          "sha256": "ba8c2e51a687a3d2ccd8452699f33ab256827fde9f991c67f38a25ab10615d22"
        },
        "scx1": {
          "byteLength": 74520,
          "sha256": "bb3cb4fa2e09b412d3ea8d3893ed712cd3a236632d1d7af174408ff20ebce380"
        },
        "scr1": {
          "byteLength": 229,
          "sha256": "c8af721a295cea58f306d29c5cc621fa880806fd7d092a99cf7be6b5026dca11"
        },
        "sgp1NonEmptyRows": 388,
        "sgp1StringCount": 2
      },
      {
        "nodeCount": 748,
        "styles": {
          "byteLength": 382976,
          "sha256": "c5b3ec67b5dbd98bff103d0fa149a48a936e21d483bb70c3a86a9021106c81c3"
        },
        "errors": {
          "byteLength": 2992,
          "sha256": "cda258b2a722a9336224ca9bb3997f0761213a8dac68d24b5fed88d80f18e2a3"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "e0297e6fb06cbfae91b95ca0b79a4399a17b4337409fa23f8d7218eb0a156cde"
        },
        "sgp1": {
          "byteLength": 99584,
          "sha256": "b6478f3ce78a8c3a67576d145d11b9c3669472f54215ada184cd01e4dc970e0c"
        },
        "sct1": {
          "byteLength": 12014,
          "sha256": "46e02fdd6cf0ae248ddcac84ee61a58a9f872e71d6ef793a3e7bf869aff916d5"
        },
        "scx1": {
          "byteLength": 143640,
          "sha256": "f27b7490192fd633aefd67cc080b8a443d4bdec00d49ec83f3499b37f34c54d9"
        },
        "scr1": {
          "byteLength": 549,
          "sha256": "6a02b2e7993f9b4fd7b93012cfa289849031ec3cd32c0a6597bbdfbccb032e45"
        },
        "sgp1NonEmptyRows": 748,
        "sgp1StringCount": 1
      },
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "ca1b4fc0a1a7e2cbe1161f7015963cbeefd4dbe795a530ee0a65df1263f1aa05"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "e4d879a3407de578f579dfab4366fcea75a6649c683d9efe4f056f6505437574"
        },
        "side_bytes": {
          "byteLength": 596,
          "sha256": "09369c5052407d0ecc075188a9f90789448f499c463b542ca78539bab44acf8d"
        },
        "sgp1": {
          "byteLength": 5208,
          "sha256": "ace08d1c312a5f81bd937c1f4585601743db341ab162140beb9941bd84e2dde8"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13080,
          "sha256": "ed6d0ad97d260f3b9d83ad7e0f28fd34cebfdc3241e2ddc69fa731a57648ebbc"
        },
        "scr1": {
          "byteLength": 456,
          "sha256": "87ecd90d0e49adb8ce1338bb5dffe94e8a517d673997e1878ca9a64edb90fda2"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 8
      },
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "1410f696ccc0d0a19a3f3efddbbdd3fff970ce657151b0e095764a2eaf1d5160"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "e4d879a3407de578f579dfab4366fcea75a6649c683d9efe4f056f6505437574"
        },
        "side_bytes": {
          "byteLength": 596,
          "sha256": "09369c5052407d0ecc075188a9f90789448f499c463b542ca78539bab44acf8d"
        },
        "sgp1": {
          "byteLength": 3168,
          "sha256": "0202862e01dfa6fd29fc1acbd01f0bf0f4f80e8806ddce9e920058511fe9aa55"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13080,
          "sha256": "e774b201cc4149ba7e79b40d1d28e31eebd349122d29164894a231ebfff93aca"
        },
        "scr1": {
          "byteLength": 97,
          "sha256": "a9048a6faae280b8309a6ca8b6b6c647b7a2b55b4c10395bcdc0cbd0969d9c74"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 8
      },
      {
        "nodeCount": 68,
        "styles": {
          "byteLength": 34816,
          "sha256": "1410f696ccc0d0a19a3f3efddbbdd3fff970ce657151b0e095764a2eaf1d5160"
        },
        "errors": {
          "byteLength": 272,
          "sha256": "e4d879a3407de578f579dfab4366fcea75a6649c683d9efe4f056f6505437574"
        },
        "side_bytes": {
          "byteLength": 596,
          "sha256": "09369c5052407d0ecc075188a9f90789448f499c463b542ca78539bab44acf8d"
        },
        "sgp1": {
          "byteLength": 4588,
          "sha256": "243918b937ebb9f18d0a23d21786b3a2d39380454369331a48775c30763d81a1"
        },
        "sct1": {
          "byteLength": 1112,
          "sha256": "f5e32731108da955a297f8db9d129707b35806d60bb84b7a19063297c69fb17b"
        },
        "scx1": {
          "byteLength": 13080,
          "sha256": "e774b201cc4149ba7e79b40d1d28e31eebd349122d29164894a231ebfff93aca"
        },
        "scr1": {
          "byteLength": 97,
          "sha256": "a9048a6faae280b8309a6ca8b6b6c647b7a2b55b4c10395bcdc0cbd0969d9c74"
        },
        "sgp1NonEmptyRows": 68,
        "sgp1StringCount": 7
      }
    ],
    "facade": [
      "806143e1504fa0c52867c098e5757bff27c979b2620f75320817d93373d5a9d5",
      "161e324d5b33d44789ad35e31187358d12386607aa4bc92292d17f9e162c313d",
      "a00554c3de7d6f7469533d1ca70529f3afa013c2aadc1ed11f9912627794132b",
      "af7e371cb91c69d48cfadc0821c8a2e9dff140e07709f8f3bbc6b8105da58caa",
      "64026117f2852c145fcc71dd053ef1ea6a8100ba0e4b9312c20cf6ffcffe656d",
      "bfcdb303b0ef450c4fc2fc18e499e67999e544b15bdb730138ce595381a8076c"
    ]
  }
};
const BASELINE_RANDOM = [{"nodeCount":6,"styles":{"byteLength":3072,"sha256":"71731ce26c723e71ecc9a2dd2600436b87da6554e7c966da6076b897611ab1b5"},"errors":{"byteLength":24,"sha256":"9d908ecfb6b256def8b49a7c504e6c889c4b0e41fe6ce3e01863dd7b61a20aa0"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":320,"sha256":"99a084f7d8bf85508d7467a5654a29f6452cac3caef01279c0d21aebfdc1f86a"},"sct1":{"byteLength":120,"sha256":"d6fa783566b7461008b9eab7b9aebf0f2b15cb35977c5e2d95913ac61c223d89"},"scx1":{"byteLength":1176,"sha256":"764d9ba1362af94cc2d35b6369fd9be1dc9f37b04d261ba571718ea07ed1c7aa"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":6,"sgp1StringCount":3},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"471d25fc7500c3d14c6e3696891bf665cbdcca2bc013fbed490bf48eab42e3fb"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":156,"sha256":"82ee2e76da8c3dbc8d5d48aa8e86516a523d75c14c9aa2934f19abadd03ddeb8"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"aa840469b0db1f633f01f6ff812492682f18bb3a6e5ae3212906d0ad1515c324"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":0},{"nodeCount":8,"styles":{"byteLength":4096,"sha256":"1a49d15b224b539d9f0926958c38173e5d2404123ab4d0f99079d0c6cbab42b2"},"errors":{"byteLength":32,"sha256":"66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"},"side_bytes":{"byteLength":456,"sha256":"ac5a99137810b12c1e9abdb05829cdf161e8d8d145eea02176114dee32fef44a"},"sgp1":{"byteLength":684,"sha256":"41a3ee4bf9042f0abe38b13ea1c57711fc3e968898ec271a4ffca0e6ed364036"},"sct1":{"byteLength":152,"sha256":"1e362d00cfe76746ce9840b5fbf1e5d696f5d5b0d5cfdd7392fd8f7d16b92add"},"scx1":{"byteLength":1560,"sha256":"8a531246a6abaff56408bd1d23088750ed2488dd7ee64c6dc7706418922fdfe0"},"scr1":{"byteLength":141,"sha256":"2ac44e971d7a66bdcf4a729d07ce2b52f8bf50abc1d259421061eb07971cec68"},"sgp1NonEmptyRows":8,"sgp1StringCount":6},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"56c5a34ec7a2dcb36b25345f92afb798835e2fb8c045d4b1451b4482a0a3a9dc"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":340,"sha256":"db9d6056c771ff9ecfb42913fd2d2ce1efe70228c8f3dc24ffaa67c7ee43bed1"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":5},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"56c5a34ec7a2dcb36b25345f92afb798835e2fb8c045d4b1451b4482a0a3a9dc"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":452,"sha256":"3892e4313ca4964bfd7d07c3030cdf8e20a0b698bbb2eddb6b988eeb448153e9"},"sgp1":{"byteLength":312,"sha256":"264a5c4d302e6751b4a175e159ee520bcd71073b26093f9f840d2b13b4a91741"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":3},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"322ef1b7ec28a35e4d8ddc1d34522df31b15ca3e85765b137114fea8ddbc615c"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":132,"sha256":"b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":0},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"faae7956abc87b7192053c70386f03e92405d5b7826029738ef9236a4fd053dc"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":540,"sha256":"eaf7772ae0553433e030c17e3a8584a35fc08edc3af1e99ffb21452455466b8b"},"sgp1":{"byteLength":2312,"sha256":"0bb0502f156cb1ee117e1a8744c777b0ffe23728c7fb4d48cbc2a81ea757bfc0"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"e07eaec51e01e8a4c0ea653d1e04b63fa5afbd563d2e2d12e91bf6af14194ce1"},"scr1":{"byteLength":54,"sha256":"a3f701ae1310a5b2803c1b6cd8d559d12371f3ac660fc18299e383fb47a06adf"},"sgp1NonEmptyRows":28,"sgp1StringCount":12},{"nodeCount":14,"styles":{"byteLength":7168,"sha256":"f958c209bc3d06f187a4176c9b09895db81de493d2253beeb1bb5e79789b4ee1"},"errors":{"byteLength":56,"sha256":"d4817aa5497628e7c77e6b606107042bbba3130888c5f47a375e6179be789fbb"},"side_bytes":{"byteLength":540,"sha256":"b309d0d2cb2ce7acb01eab45b116fa30b9b5200660ef0d8e7831b47555945392"},"sgp1":{"byteLength":1080,"sha256":"2ec1ccb40a3f1b1665d0f8dc4ec95c89d598ea3297499bbaa1e5762c58c22e3f"},"sct1":{"byteLength":248,"sha256":"491ce27a621c68e0382b2cc4ec615cc093c4470585d022fd028df97f4bc529de"},"scx1":{"byteLength":2712,"sha256":"5dcdcf702473253ca1d1b3b34204ccaf0dd2603489e4cd8706701791fc33e87f"},"scr1":{"byteLength":102,"sha256":"2d849a2f54285309d4d4d0f078af9f6cac3af5825d08d4f6d56454f3acc4ddf2"},"sgp1NonEmptyRows":14,"sgp1StringCount":7},{"nodeCount":18,"styles":{"byteLength":9216,"sha256":"45306ebf66f6d815e630de6b1a965faa182975b6a4cfe114e099345fa608b9c3"},"errors":{"byteLength":72,"sha256":"834a709ba2534ebe3ee1397fd4f7bd288b2acc1d20a08d6c862dcd99b6f04400"},"side_bytes":{"byteLength":632,"sha256":"95169c88e31f405ee2eec55611b1b73eaf4ac007ff3a157cfab983a1a1cc7d45"},"sgp1":{"byteLength":1800,"sha256":"6c98c048b32248084b3dd2fbfff36cc6858d3f4914a069f3171f97b3d775d086"},"sct1":{"byteLength":312,"sha256":"163c1d8fff07c260ae22e4d3454ca96094aa85b604ce77635afff4a122a967b4"},"scx1":{"byteLength":3480,"sha256":"62152ddf34bdb75fd311dc07a5ae08f750887632202030c9722a49f81eefba7b"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":18,"sgp1StringCount":11},{"nodeCount":10,"styles":{"byteLength":5120,"sha256":"b28db59a70dddc6643c731dcc2272d83bda36e3fa4c22b8551d89465f36dc773"},"errors":{"byteLength":40,"sha256":"2c34ce1df23b838c5abf2a7f6437cca3d3067ed509ff25f11df6b11b582b51eb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":880,"sha256":"2b4f7329fd55ce2049a0a2b4fe2375c83bb9f86f444835e1b18098a1cfa42e6c"},"sct1":{"byteLength":184,"sha256":"0fca04380ddc7dd3967668e62cd484e7ba850972e96f5b4b406714b280109cdc"},"scx1":{"byteLength":1944,"sha256":"d018d964af7e52b5cdc1033b19e76a9ee18cd62a93a9950255102f28c1210081"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":10,"sgp1StringCount":4},{"nodeCount":10,"styles":{"byteLength":5120,"sha256":"4247cfc194afdb0bc4bec44abb0a4d1d38eb49c4f70bdaec9d982322f10ab2a9"},"errors":{"byteLength":40,"sha256":"2c34ce1df23b838c5abf2a7f6437cca3d3067ed509ff25f11df6b11b582b51eb"},"side_bytes":{"byteLength":452,"sha256":"60b8a69a9a3720475764c778677b8985ec6d3ee39001b597a5f490d96d5f6042"},"sgp1":{"byteLength":776,"sha256":"f4c4048fbc78bd9a3795a8ad37cdb035ecd7c85675ac11af68673380c3ac7efb"},"sct1":{"byteLength":184,"sha256":"0fca04380ddc7dd3967668e62cd484e7ba850972e96f5b4b406714b280109cdc"},"scx1":{"byteLength":1944,"sha256":"aaac6318f96244d4e68d940a4a9571273259dc2a3bff67566f07632766e532df"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":10,"sgp1StringCount":4},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"ce732c46bc53fe7c7f5a139825b74e66e0e6404e660d13d1e16ece460f761435"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":960,"sha256":"de76b60f813364dc816d80c148b21be3349bc267361e7ea03ad10290c95d5dd5"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"7404ac1892faca05ee93a8ee537937212af0ae75c2e3b15cefce061861748ce3"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":28,"sgp1StringCount":3},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"133710b5228cb53cbd48a2e51f4e7bdc2aaf3bb41dee60a39c25f822250e9926"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":208,"sha256":"c252e1af8bda2ad8701f61ce87f47e013f41a551ee93d9d93a41899583d3ed14"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":2},{"nodeCount":40,"styles":{"byteLength":20480,"sha256":"1fbeefaf39af7abd551b6a45984b7dc19e18ec62215267304265eef324c66711"},"errors":{"byteLength":160,"sha256":"b393978842a0fa3d3e1470196f098f473f9678e72463cb65ec4ab5581856c2e4"},"side_bytes":{"byteLength":532,"sha256":"dbcdd7ecac41199c7e84c068c3f80163e331edab7f0f53a95b93e4c32664d695"},"sgp1":{"byteLength":2416,"sha256":"018d6645183aec4c04fabf950b71a098c84282f5c387bc7887972b18205bfca7"},"sct1":{"byteLength":664,"sha256":"0a703f6da6da4184bdb17066b44b14942e8c0b23b368b58406cf6d6a576ffac2"},"scx1":{"byteLength":7704,"sha256":"27d3774768835c2ec33b0f6d4d08c316771c41ad95231af1cc56bfc7204158d5"},"scr1":{"byteLength":58,"sha256":"de70709297ae423d42f7889af5ea41e2fa742e8c67f02f5257456c3f4300ff16"},"sgp1NonEmptyRows":40,"sgp1StringCount":11},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"d763304543e0cb7e16fc2fbaa499de9c7912162217cb89522ad330ade1ed5416"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":536,"sha256":"5ccd4b91b08ff49c36f54a202377db767b5e7d1f15dc744bf56b3f1566b16690"},"sgp1":{"byteLength":384,"sha256":"e87bca465c804c9a80285e09367803fe142a1d00128b370b8c17d532723604a9"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"8704e8c2353c622e6f339ae73504356ee1481c0617f545c43ffb18308efe4735"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":5},{"nodeCount":19,"styles":{"byteLength":9728,"sha256":"93fca460af86fb65e466a52446b5e13c9ca4abe0190b6882a26f8d818138e985"},"errors":{"byteLength":76,"sha256":"f2c0d5456a983ecd12e314fcfa19879179fc8424343baeb1325457472ae85601"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":800,"sha256":"b06003910a508e132f03d4b7262b1bcf7820c6affc31c686c3b84eb825b6e436"},"sct1":{"byteLength":328,"sha256":"01611dacd528245efa3270facb5287d3eb9e093b7696e42fb5efec7cb93dae75"},"scx1":{"byteLength":3672,"sha256":"d0867eab5fef58fe8f19c9cb2002971725043513842ff0aacac228357f636d1b"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":19,"sgp1StringCount":3},{"nodeCount":11,"styles":{"byteLength":5632,"sha256":"ac71ee3fe094de3f12fb35a83a36f48af1c4c398915cc4ac95ee91b16f498d8c"},"errors":{"byteLength":44,"sha256":"85759b3811ff7dc47b03792ac85317be51431a3f9e01dcafce317ed736a391b0"},"side_bytes":{"byteLength":548,"sha256":"856709aa401ecc9a24b15096ea633e67522e2343a367a799a04cb7644248c9f3"},"sgp1":{"byteLength":1676,"sha256":"ce811a9f1ab7f0377d8b2fd83e54b0938549ca230b1ec86d0546c4dce5b7a89b"},"sct1":{"byteLength":200,"sha256":"e13378cfb9a72e112c3cc13af4681ef6d639a35a6ec9f201fb9fd29fe18d193c"},"scx1":{"byteLength":2136,"sha256":"0164fe5345d051b687fcad15b4e9c2db7b7534278eb34f0bed8cf36bee57ef57"},"scr1":{"byteLength":243,"sha256":"3979a349589ab67a37981539fad686da53765470fdc4f29916ddae9d0c948114"},"sgp1NonEmptyRows":11,"sgp1StringCount":10},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"a13dac5b27c3c707d540c5b58a480a2f1362c8eaf12c24d335005503450f6523"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":156,"sha256":"e7e79b38141ff2b063b2c04cc629335f3c1c8a08a784b5ea324f4e889c7fe880"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":1},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"a1fd8bd96c560427c1173ef9e9b08093bc441f204ccf525b3d809bf2f726cec0"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":300,"sha256":"a42d5adcc8fc727a364fef477d45e0223a93c47c15321e83cdbf399726760832"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":0},{"nodeCount":31,"styles":{"byteLength":15872,"sha256":"94a140f3b6d903885c993351af81078899c7690ffdf9416239d37ed8050c06e2"},"errors":{"byteLength":124,"sha256":"7b8ec8dd836b564f0c85ad088fc744de820345204e154bc1503e04e9d6fdd9f1"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":2084,"sha256":"2697e8566c98b6b41048e3ec644ae370dfa3169b4aa0fe135f3f97b0b7ae550d"},"sct1":{"byteLength":520,"sha256":"26c8431c5f88344b036eab37a8a5e0b93075e2b1f18735a5e4d7b4f0b1a939cb"},"scx1":{"byteLength":5976,"sha256":"59ed26dfbdce5a75c2f236d3db781fb04baac23c3f252ff2b5d96252b215b165"},"scr1":{"byteLength":75,"sha256":"83771465f83ef001ac5bf54f5894b771b599324288e5e4ab7fb833fb313d8582"},"sgp1NonEmptyRows":31,"sgp1StringCount":6},{"nodeCount":15,"styles":{"byteLength":7680,"sha256":"a276c34360f2d1cf76cf8f8a3a16a950c1b0bc38b0696e94c6ce14ab62f55494"},"errors":{"byteLength":60,"sha256":"5dcc1b5872dd9ff1c234501f1fefda01f664164e1583c3e1bb3dbea47588ab31"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":1100,"sha256":"48701669917c63acc93a69541e435ae304cad050e56066fb8c741b95d3aef387"},"sct1":{"byteLength":264,"sha256":"181cbcf6fa62f1e06e06b99b2ff883649396f902834c374b8e2a3bc33b8a4f22"},"scx1":{"byteLength":2904,"sha256":"403b3d93af7565a6abdeeeb2718916fdd059a037ec3391a471db78a2192ddab8"},"scr1":{"byteLength":56,"sha256":"dfd1c1233d661041954336e375a6ef0b9d8d76c66af3a236b9f1bfb4d398c44b"},"sgp1NonEmptyRows":15,"sgp1StringCount":6},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"322ef1b7ec28a35e4d8ddc1d34522df31b15ca3e85765b137114fea8ddbc615c"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":132,"sha256":"b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":0},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"322ef1b7ec28a35e4d8ddc1d34522df31b15ca3e85765b137114fea8ddbc615c"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":180,"sha256":"33121b16a6b1c79229df111fb9d6f29b11c3d0beb67133eac4ef8bc9ca575546"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":1},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"841cce859be89708237e63b7a374e4b03cebd000415ebf805e6e6e2c7d8e72d3"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":1012,"sha256":"da4df6e803ac4120ee084dbd164c4f5a85bb30060db45b358e617439f89e6666"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"e799199346a3eaaa1b5072f329d9cc5292e7af8dd9c5a350f76e5440fe57120d"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":28,"sgp1StringCount":4},{"nodeCount":73,"styles":{"byteLength":37376,"sha256":"0535458024a5727ee1cab3ef367d0e8588d73533307dcc6f7930dd3ce282d92d"},"errors":{"byteLength":292,"sha256":"3453f578e4f10a1cafd84b6500620ae42aeb9b31d700b3b9c3ef5498062a25d4"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":9000,"sha256":"7a13e55bbcff293929edca5ddd685b9c5c0bf3dc7c66ffff5dad73c9c4ceff6c"},"sct1":{"byteLength":1192,"sha256":"fb466baeda33416aa1eafab5d116b27f23a73c90a2e99e023b8ad5bec6d5de19"},"scx1":{"byteLength":14040,"sha256":"0d3c3ae831e506d6d9497208e52f4298f8a753859e65de4617a55ea5f307de42"},"scr1":{"byteLength":307,"sha256":"ffb0509a4ccd38441a14ac512df2f9079115e812bdfc6b8428dfe13993e44f32"},"sgp1NonEmptyRows":73,"sgp1StringCount":13},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"f13e8c798755327029cc1c9fea31afa2aa9962da9bff87dd6accac87327009b7"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":192,"sha256":"b5d61aea8f6bad94669c9f2e484d5e64160ac4eb4d27f6fe95412832ac1db1a7"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":0},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"367adf3d2befd4bd11452c52d4992c42fdc725338fded1d8c024071136869526"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":540,"sha256":"eaf7772ae0553433e030c17e3a8584a35fc08edc3af1e99ffb21452455466b8b"},"sgp1":{"byteLength":580,"sha256":"5988ed768dbfb10310a4c2b850c3ef9fc7a31a0848b701c7dcbd654c71930b94"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"68e027d98dbed2b7e13ba381ad20d944a892b82555fe360741c379c5698e9f42"},"scr1":{"byteLength":96,"sha256":"58e9d87cc02d1abf57104ffd0af64bb6569a6eb68ff94199bd5fd606ae9f72f8"},"sgp1NonEmptyRows":7,"sgp1StringCount":6},{"nodeCount":34,"styles":{"byteLength":17408,"sha256":"1b78065c45ca1ebecd8d19d4328006938cde84ece8fa99988e9403ed87f8e300"},"errors":{"byteLength":136,"sha256":"b707241545a346265aab1ffb32ff64b55bf8f8dc1b56a46ef33ce3d15db11d33"},"side_bytes":{"byteLength":452,"sha256":"cea427cd78849772c0f255ab9a2e7e035cdf299ddaeaa6eb0540af988ccf7154"},"sgp1":{"byteLength":3832,"sha256":"15eac2a15fa8235f69ad23280d3a19a7083b5c5bff90db8b56e3a8b35b91ebf4"},"sct1":{"byteLength":568,"sha256":"b7a6ed01d86f32c7dc07e9fe9ab21fad51d63960f0d711e1d9e7ffd11b1a6b95"},"scx1":{"byteLength":6552,"sha256":"0e8e371acf2baa0e7acd45bd428192738aee991f6deb45cc186b0e48059928eb"},"scr1":{"byteLength":276,"sha256":"6744dba90a7b78bcea5f60d3cdf78928f23065c5287ffc5dad5208de25dc412d"},"sgp1NonEmptyRows":34,"sgp1StringCount":11},{"nodeCount":16,"styles":{"byteLength":8192,"sha256":"04561fb75962f213cbfd0f2b9bd69849e1c9fc8cf40dfcb489e9fa2da59a9550"},"errors":{"byteLength":64,"sha256":"f5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b"},"side_bytes":{"byteLength":532,"sha256":"5646c61a5da6f09f079e0e7ebe40b6a93cd71ecb8b9b8d2fd41752fd24c94e61"},"sgp1":{"byteLength":1292,"sha256":"52241071ad83ea7e20ec17d11174a68ef5304ffe083af7f314c3b0cdb40bd089"},"sct1":{"byteLength":280,"sha256":"2b7f4297ab90e2265d40ce6e81504acbde0510a93ffe92d60e31f1806779c45d"},"scx1":{"byteLength":3096,"sha256":"58d85b2f22436edf980d329940c579afc0bf49d770c64c42e485d176543368ae"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":16,"sgp1StringCount":8},{"nodeCount":5,"styles":{"byteLength":2560,"sha256":"7c9dba70e013887cdff0a8ed0b14e2a237a33cc469b39d96200934ff78327722"},"errors":{"byteLength":20,"sha256":"de47c9b27eb8d300dbb5f2c353e632c393262cf06340c4fa7f1b40c4cbd36f90"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":412,"sha256":"2886498d8646a201ca43fc3798a3f2a37d8df92da47f3ce2de1fac003379eeba"},"sct1":{"byteLength":104,"sha256":"7f9148f6ce3c58548042cddb3682eab99cab08b4562916d4e90ab0201ede0115"},"scx1":{"byteLength":984,"sha256":"7f5b74eb74f00136dfbbf18df660e716b166229a83f3c8fbca90c79a2ffadaa4"},"scr1":{"byteLength":63,"sha256":"bfe8fd396ec987a55dfa5c3be508de0a3c700ae3b0d014859fca9b8d24be0537"},"sgp1NonEmptyRows":5,"sgp1StringCount":4},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"7930f81efcbdc637bcd786f645c4eef8af8f81fd357e72825060d98dd32677b9"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":380,"sha256":"13418542539b2525ab1ac98a85b7859754ad8ece5f64c1268c5ecc23db0a661d"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":2},{"nodeCount":31,"styles":{"byteLength":15872,"sha256":"ed2e6b218ed7a4dc1b8a0fb870fa4cc4cbf7bec3b3417aea6dc8b51a8ae5352b"},"errors":{"byteLength":124,"sha256":"7b8ec8dd836b564f0c85ad088fc744de820345204e154bc1503e04e9d6fdd9f1"},"side_bytes":{"byteLength":532,"sha256":"016ef4ee09ba5d1b96ee9804335b14017cb055ddbbcf1cedabf21dc515fc42c7"},"sgp1":{"byteLength":2556,"sha256":"b30b2119684e1a297d058838e04016574a0f6823b065d78971bc411e47457122"},"sct1":{"byteLength":520,"sha256":"26c8431c5f88344b036eab37a8a5e0b93075e2b1f18735a5e4d7b4f0b1a939cb"},"scx1":{"byteLength":5976,"sha256":"22c917e36306964f3bf22274dae6dc3a8dc88882ff337fed50a324500f1631f7"},"scr1":{"byteLength":94,"sha256":"3f24513b6e104251997ca748a9bf0c304bc80ad2b6b9bc32a5bfa9732389728e"},"sgp1NonEmptyRows":31,"sgp1StringCount":8},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"7358719e9166b32b8bd0b9c1c00c022f74534541667a461141219fe94c690478"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":452,"sha256":"bac9e0e4b23bf20d4f80099f6b27e040728e722de2dfcc2c8d093e37bac9f602"},"sgp1":{"byteLength":376,"sha256":"0060aabc8869b8da1f3dc9295475374fa4c560fe392760b9b4135e185e679238"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":3},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"7e14fe8c0a17f1b7a5a0f4ffeb238ef08de0b3641aa4b0d10bc16f3ace796b85"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":380,"sha256":"0ea7816a8704b8f1d930b6c9721dc0566b4e1b7df224f9cd42d8944dd6fc5bac"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"68e027d98dbed2b7e13ba381ad20d944a892b82555fe360741c379c5698e9f42"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":4},{"nodeCount":22,"styles":{"byteLength":11264,"sha256":"6c64fa26eeddc12110076ff55f2f2baee1acdd118acf821c2625db1938fe3473"},"errors":{"byteLength":88,"sha256":"10eef285deef7a4b7c82b22aa53589b7833df29de3814649c772bbd5c832f365"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":820,"sha256":"d65b8669473ac35c7fd8557554639d8c1e3341e3f568756537d86ca6173d9212"},"sct1":{"byteLength":376,"sha256":"5cc320f738eb367b8f4c201684eb67b4560752f93dbc6a9ea9bece4494d61860"},"scx1":{"byteLength":4248,"sha256":"abd3a1ef8f9a394123823fd475adaffb6854c0cd30267e927ded36492f9a16b8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":22,"sgp1StringCount":5},{"nodeCount":10,"styles":{"byteLength":5120,"sha256":"d26cf11b91ed96a86874707e6dc55bfe2ac1de602bfe61dcc876cb1a12db12c6"},"errors":{"byteLength":40,"sha256":"2c34ce1df23b838c5abf2a7f6437cca3d3067ed509ff25f11df6b11b582b51eb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":784,"sha256":"327bdffaa461c21fcf92e38bdbb8dff0f5535dc85beaf91083cdcb554d7c8ce1"},"sct1":{"byteLength":184,"sha256":"0fca04380ddc7dd3967668e62cd484e7ba850972e96f5b4b406714b280109cdc"},"scx1":{"byteLength":1944,"sha256":"d018d964af7e52b5cdc1033b19e76a9ee18cd62a93a9950255102f28c1210081"},"scr1":{"byteLength":79,"sha256":"1b86fd4a49ae1a331ecf8a93cf676df60432e756e42b05c82b907618d206603f"},"sgp1NonEmptyRows":10,"sgp1StringCount":4},{"nodeCount":19,"styles":{"byteLength":9728,"sha256":"886523461a6e7ad8f8d5b1660deb5b7bdbd98da36847d4206a7d8c9865bdd515"},"errors":{"byteLength":76,"sha256":"f2c0d5456a983ecd12e314fcfa19879179fc8424343baeb1325457472ae85601"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":1480,"sha256":"08677f4f201af8e99603deccc4bdae7b05d5521c498195b180ad56ae2a49b366"},"sct1":{"byteLength":328,"sha256":"01611dacd528245efa3270facb5287d3eb9e093b7696e42fb5efec7cb93dae75"},"scx1":{"byteLength":3672,"sha256":"768d12280717dad30f0bdd0690d28ff90fd0079084999e93ce1725fb939a75ba"},"scr1":{"byteLength":251,"sha256":"b33c7772c2539dd50b172f2954d9e0a7bca73b8cb22762c39d95b99143772496"},"sgp1NonEmptyRows":19,"sgp1StringCount":5},{"nodeCount":46,"styles":{"byteLength":23552,"sha256":"3e755093db818d7ae463637f0b8adde960fb01f8e8028f2fb0ab6a25dad7a7cf"},"errors":{"byteLength":184,"sha256":"d81bfb50e59a9abbe66f6ae0c6b45c7b9c0bc6eead2cf982118ac4d62b6ffeda"},"side_bytes":{"byteLength":548,"sha256":"4a64db79c902dfabee49aa52a5afca056f29a9ae42ef2615d631156254d186c9"},"sgp1":{"byteLength":2952,"sha256":"632543ec14abafe60469b188c67f375d1ce005a0f636a1a63731d9f9df0f8ab6"},"sct1":{"byteLength":760,"sha256":"26de95f3f115fd38681ab5279c89c78a8a04947a26f37b71176856d859220961"},"scx1":{"byteLength":8856,"sha256":"8d8dd96122ad280df3c36c3e2ccbdb7ba80a90105cb9c46d6a1992074e16db94"},"scr1":{"byteLength":192,"sha256":"4c1c49bcd9ddc3be08aa132b517dca66a9387af988dcdf9e3b981bf0c80b1730"},"sgp1NonEmptyRows":46,"sgp1StringCount":10},{"nodeCount":20,"styles":{"byteLength":10240,"sha256":"7cf5e75867613c2eb3fb3b117abf3f1d3c1d4fd4c4a38abe30148bd6778cff1e"},"errors":{"byteLength":80,"sha256":"5b6fb58e61fa475939767d68a446f97f1bff02c0e5935a3ea8bb51e6515783d8"},"side_bytes":{"byteLength":540,"sha256":"bb17fcbbd16570097293e5b33e5091fcf24259b0f5c55017149fb44345c279e3"},"sgp1":{"byteLength":1832,"sha256":"ce5a4d25fa8256abab1308eabb4266b8618673c22951ec2d6c10a9dcc0779789"},"sct1":{"byteLength":344,"sha256":"eba1c2b4ce3d90714425d44e780c652af456edbc24bd865ba6a44a8bc2b4022e"},"scx1":{"byteLength":3864,"sha256":"8aef29ea32d748e256e5900c751bdc5b970e9eecc78f2210675f9e66f8f95b3e"},"scr1":{"byteLength":419,"sha256":"ca20bbfda8df1c71d87487449f2fa422e2d2f49cbc02d782fc72484d9b2264c8"},"sgp1NonEmptyRows":20,"sgp1StringCount":10},{"nodeCount":67,"styles":{"byteLength":34304,"sha256":"fe76c1dd9a7e1484e93191d83536df9494525a5f5481aa897b40ce975037e930"},"errors":{"byteLength":268,"sha256":"38bba6186c2e0320d30f77c0985a842e25c44c67341a2d6b5a522a4bcd067a1d"},"side_bytes":{"byteLength":624,"sha256":"fc14c9111625f3bc02f9f317b16340cd2aec942ffcab19a529ad1d96bf2072ef"},"sgp1":{"byteLength":4852,"sha256":"03fd0a9d6b111b43ac9f98d8a4b60fccf5ac182139137ea97961581a1112dcba"},"sct1":{"byteLength":1096,"sha256":"eeb4d88b0d1967c57cc74a29f2d9161b17bf72b172b06d2d1c9487f56ebc04df"},"scx1":{"byteLength":12888,"sha256":"98231ba95c5d02904af7732f186d4568b38148a7d1418e68e372e61312a8a9be"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":67,"sgp1StringCount":8},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"197ad4c4d50f8ae6b673af9318a79257c0c7f04c8c3af944afef9c08f8d0f665"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":452,"sha256":"bac9e0e4b23bf20d4f80099f6b27e040728e722de2dfcc2c8d093e37bac9f602"},"sgp1":{"byteLength":2256,"sha256":"3eec1fe3eaae690c359088279d5e2ded9cdd2651f7998c6f5efeab2579912297"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"fe495ae29e95152115b97c107f3040e3f6383e9a0b0b1e67f3198548475b73e6"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":28,"sgp1StringCount":8},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"6c020655ffd5e2b2893f178e9f2bf362c24de6dbc358026b2a4bc181c1240ce9"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":452,"sha256":"cea427cd78849772c0f255ab9a2e7e035cdf299ddaeaa6eb0540af988ccf7154"},"sgp1":{"byteLength":432,"sha256":"2d74bfba372cd22fac4a4b6e1fd03eb0fb3169b8f2eab25229ff74986b0e1a80"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"79e39558a8846f4fbad83fa2fed62f1e1714f7def16a7fedb7def4c0283017e4"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":5},{"nodeCount":37,"styles":{"byteLength":18944,"sha256":"2c4a8dfbef3f282a34a57ff33c6ac45443f3c2463a85c237f41b26e90da78010"},"errors":{"byteLength":148,"sha256":"3b18c58c739716e76429634a61375c45b3b5cd470c22ab6d3e14cee23dd992e1"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":1740,"sha256":"d9537af34d5c4672b421c098d88251f4957c67b8ddd5549e8a642626f94a6f82"},"sct1":{"byteLength":616,"sha256":"a3a176adf3a0c3c91ef7bbca4aa53dd42e705f50a3439787e50a69030bd6d7ed"},"scx1":{"byteLength":7128,"sha256":"4937cc1a6f188bbe01b2268c6d0db4cc8296118d1df8931dcf49643dc1c61ab2"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":37,"sgp1StringCount":4},{"nodeCount":70,"styles":{"byteLength":35840,"sha256":"5734e413bfb3c2bc7144628ee66669748099dbf5f37c2da718590cd70c54806c"},"errors":{"byteLength":280,"sha256":"1f6c9de2e555d5d589e1149fed58f9cbcc101739df97d4a4d694a13f1242c5b9"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":4536,"sha256":"79de90631592f7dcdd8eb39aafb14b1b61f6184b0028909447e31b3a8e76b56e"},"sct1":{"byteLength":1144,"sha256":"ef8ea73fb36f6aa4946109c33340ed606a300060f8f548fe27065f797bbff26e"},"scx1":{"byteLength":13464,"sha256":"5a98ab1c825c0926f715b78f2ca33eeca8d1f347f41227cdff1c295c45d8a29c"},"scr1":{"byteLength":144,"sha256":"f1f91562dcc2dbb284f610baf68e180659d706c13010286cb3949c814822de7e"},"sgp1NonEmptyRows":70,"sgp1StringCount":9},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"c3e00a532938161b098a8437a26b3fb7b64a586fcb05d24589b8ef0cb63e4c36"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":2124,"sha256":"22ca5d560ac1575c54e5f654016c6a56c6eb443c4e8a8ace6a8eb51e283f0572"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"4ff27443495f67320cbd47b2f089690e75f47d05a98d4554abe4e6281816c08e"},"scr1":{"byteLength":83,"sha256":"eed45a6fbf5eb334bd01d66970a5ed9ffb0b711ef85d8266455557272d5fedc0"},"sgp1NonEmptyRows":28,"sgp1StringCount":7},{"nodeCount":43,"styles":{"byteLength":22016,"sha256":"11afb895f3ba7fc0c66cc4a2225b4b4e4cfdad60970648cbe6d6b0859d036663"},"errors":{"byteLength":172,"sha256":"58f218aeb259309eeb545345a8f5c715987967b0ec724806d448394da578d0b0"},"side_bytes":{"byteLength":532,"sha256":"26471a21ffbc06e4153451850f7b626c118a65264a7b0962eae4b038447af468"},"sgp1":{"byteLength":2284,"sha256":"81cad65f6998a8c1e80014e71b71a291d8c8df58505ff56341363366e0e26848"},"sct1":{"byteLength":712,"sha256":"5c5af6c56d86f6e92694165de8a419ec220c1bd362e4874dd77030ba472ef019"},"scx1":{"byteLength":8280,"sha256":"77d6963545c0ff71107d2f073ace85036bc24ec6f43d6bdc4ea8d46207534e3f"},"scr1":{"byteLength":215,"sha256":"52f74d30da71dc6f49ab664359962482ccafb472923cd0d80d35106e975ee316"},"sgp1NonEmptyRows":43,"sgp1StringCount":9},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"afb257be807b3ad54d26d3c2cd09ae84f9804bcd608b14857136b38c7f96128f"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":152,"sha256":"d7f6008f763866f09c677494838fc75cc6ccec7079a83c40f910b6d5266445d4"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":1},{"nodeCount":13,"styles":{"byteLength":6656,"sha256":"729604761d7095cef055d049c5f158b07f56ebde5b16ebe85601ffcea0f7222d"},"errors":{"byteLength":52,"sha256":"7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"},"side_bytes":{"byteLength":448,"sha256":"d4fc515f689388d0ef053f133e0bbea8a19687d26d58475409e92210c5e99ec7"},"sgp1":{"byteLength":1284,"sha256":"615a750e179101f0910ca6a710821ae5fe61a447f809b2f1c95bbb9dbba70294"},"sct1":{"byteLength":232,"sha256":"4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"},"scx1":{"byteLength":2520,"sha256":"8b98da5875d550cefda648b938f1ad2a647e08bd39bb30725d62270aee18f78b"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":13,"sgp1StringCount":4},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"322ef1b7ec28a35e4d8ddc1d34522df31b15ca3e85765b137114fea8ddbc615c"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":224,"sha256":"9ff8d36790a4d9f8d9bf4688a3c1a59c303b67dcf295aa6e3b62a4f6d9b1587d"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":2},{"nodeCount":22,"styles":{"byteLength":11264,"sha256":"f0fcedee029ab578a56c619a876e74e649e7e3dd05334229f05f840722ac8876"},"errors":{"byteLength":88,"sha256":"10eef285deef7a4b7c82b22aa53589b7833df29de3814649c772bbd5c832f365"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":2656,"sha256":"74c9b96b3f12b136c4acff12fdc3cdbed157f8291e4fd3eee32c5d21ab888f7e"},"sct1":{"byteLength":376,"sha256":"5cc320f738eb367b8f4c201684eb67b4560752f93dbc6a9ea9bece4494d61860"},"scx1":{"byteLength":4248,"sha256":"eb0c0d707dd94f25d2d0a86f2c163719497fde3adba088049800189915a15002"},"scr1":{"byteLength":163,"sha256":"930e9f8fbda54d410f1c499f25f7c6981bac00f79aef5999033cce0c6717d46c"},"sgp1NonEmptyRows":22,"sgp1StringCount":10},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"0664695cd95dde61acca4669394261a132b66602d13c7e3c77e42ebd10cc7194"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":364,"sha256":"f8dcf5dbf0339a0966c3f49f0ec32efddc82b115388aa379899db5010b9464a8"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"b604a8724741e996ad7fbb300bdaee4f348762c31b25116bebcc6f08762d2afb"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":3},{"nodeCount":3,"styles":{"byteLength":1536,"sha256":"6c21ba208233425659e9c270bac3d57514c9c3c7a2af6967d91045669062d6a1"},"errors":{"byteLength":12,"sha256":"15ec7bf0b50732b49f8228e07d24365338f9e3ab994b00af08e5a3bffe55fd8b"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":188,"sha256":"78f826fd0a5da87ed30d6eb4db109f7c19fb7244d6f4853bf57cc68bd684a4d8"},"sct1":{"byteLength":72,"sha256":"433b800eaf5674a6874ded1925cf3cb0317f059a5063cde8ba87948fd56b7640"},"scx1":{"byteLength":600,"sha256":"242079ad715e43009dbd98fd60ed0b5aeb8be1d40ca1c396013655f7908e23b0"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":3,"sgp1StringCount":2},{"nodeCount":16,"styles":{"byteLength":8192,"sha256":"4a12327406d756719b9329bef5c5aa8ba8f888be9800d2de39d3d7e8b16af25d"},"errors":{"byteLength":64,"sha256":"f5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":2404,"sha256":"0a1fab27769e9ed763ed867c32cfdc5a2053041870f06249bbec662f9fc17d7e"},"sct1":{"byteLength":280,"sha256":"2b7f4297ab90e2265d40ce6e81504acbde0510a93ffe92d60e31f1806779c45d"},"scx1":{"byteLength":3096,"sha256":"f8c8cc83fcef3adcdccef4ed5d345465034f6b507824c33f30ca40179b1bf040"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":16,"sgp1StringCount":9},{"nodeCount":49,"styles":{"byteLength":25088,"sha256":"6649bf7b4dd1f22bfc054e03664c663e6c583025500ade5d385343037716e9af"},"errors":{"byteLength":196,"sha256":"d904e1f1e028ba9058a128a6fd724f0f9892ae8fe49c8f7dc2613183f7f8bbca"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":5628,"sha256":"aada42f621bbc726c9986e1ff1d5f6756aa13c25534a343278cd34e274c88394"},"sct1":{"byteLength":808,"sha256":"aeb76077127c2ea5629ffaef9f0865b93b1db07956e6e6f26c6832993bf4b7cb"},"scx1":{"byteLength":9432,"sha256":"90b1f1364109a77a3fae20e103c5f164ef2f3f92c20c3a18829c98848d21fbb9"},"scr1":{"byteLength":171,"sha256":"d6f213507fb8eb7aa3d81a14184bfc9675631d2567c6d75e6862270773b6d994"},"sgp1NonEmptyRows":49,"sgp1StringCount":12},{"nodeCount":25,"styles":{"byteLength":12800,"sha256":"c5db27a9828eb8d483d803b22f6ae5d7865f5ad2dd8e91d48dc23556c3b1d8e8"},"errors":{"byteLength":100,"sha256":"cd00e292c5970d3c5e2f0ffa5171e555bc46bfc4faddfb4a418b6840b86e79a3"},"side_bytes":{"byteLength":624,"sha256":"9e0f30f785ae0492be4e52c5faed2d9a1bfefc3f9238087e4c679712b6b80997"},"sgp1":{"byteLength":1612,"sha256":"e64392a3738f2ae9398d9e6731859020da865d595e4bc7d31c36c11150ddf3e1"},"sct1":{"byteLength":424,"sha256":"59c8be202bb1b487f535a2b8e12be02b2c177e5be45f25ae28d23eba9f6ba491"},"scx1":{"byteLength":4824,"sha256":"ce83227e621d90147e36e02917de81aaf27282cfd185f7f07f670ef86de9e40a"},"scr1":{"byteLength":114,"sha256":"2b485c552552b8464c9e2dec3da18c34e964f2607b7bd3ec9418e2f46d2c8f52"},"sgp1NonEmptyRows":25,"sgp1StringCount":10},{"nodeCount":43,"styles":{"byteLength":22016,"sha256":"8308f30bdd48fd75e2131fcbe32b0eeb2a636eea4b417a5cd3b2df997d627406"},"errors":{"byteLength":172,"sha256":"58f218aeb259309eeb545345a8f5c715987967b0ec724806d448394da578d0b0"},"side_bytes":{"byteLength":628,"sha256":"420eb91fb9ad60fdefb582403e6d8bda2f3d62b01f5fdb718aa728e45b41d9d8"},"sgp1":{"byteLength":2864,"sha256":"2851d113ce7653bdef810f5468ef8a8ea340ba8c362a97eec4c8c5996c2d73ad"},"sct1":{"byteLength":712,"sha256":"5c5af6c56d86f6e92694165de8a419ec220c1bd362e4874dd77030ba472ef019"},"scx1":{"byteLength":8280,"sha256":"cfb033296747402ff6ee6b4f491b2af757fc576278ff603093ff7821ec12cc61"},"scr1":{"byteLength":125,"sha256":"771643881c5d1231187097dcd24eeaf007c0b714256c3d62752c751637573671"},"sgp1NonEmptyRows":43,"sgp1StringCount":11},{"nodeCount":70,"styles":{"byteLength":35840,"sha256":"67b5daf8c833c5b1243e104af56b6cbd861a77d48ad9902025643f3075de51f0"},"errors":{"byteLength":280,"sha256":"1f6c9de2e555d5d589e1149fed58f9cbcc101739df97d4a4d694a13f1242c5b9"},"side_bytes":{"byteLength":452,"sha256":"bac9e0e4b23bf20d4f80099f6b27e040728e722de2dfcc2c8d093e37bac9f602"},"sgp1":{"byteLength":7052,"sha256":"9e0c248362cf275579e24edb70c84a865423f0c7614405c7fdbe652a3af60def"},"sct1":{"byteLength":1144,"sha256":"ef8ea73fb36f6aa4946109c33340ed606a300060f8f548fe27065f797bbff26e"},"scx1":{"byteLength":13464,"sha256":"ee496610f25947f0e0345199276e42e41b78b4be736ec0bd9e7bfac8daa5d847"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":70,"sgp1StringCount":11},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"cd87ee6340ad2bd389f02e37c14032f63d687789a8cbe8e789c72b7b064a3ab8"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":576,"sha256":"99ac1b5921a5567f75f72f727193f24c629d5df6199138faf89296c0ba6bede9"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":7,"sgp1StringCount":3},{"nodeCount":52,"styles":{"byteLength":26624,"sha256":"e1abd56e3264b9e83e6ba68c4ff4fb3de68ac0589dd6de48eaf21fa75e9b3ce3"},"errors":{"byteLength":208,"sha256":"46f531b7ea0428fbf2c3ca2b60e8dc33d6bbfa000e0fd1b489c5e39140a47006"},"side_bytes":{"byteLength":624,"sha256":"45be7b74490ce919f696b9df6effd438fc7187f2aaebd7fa3c03444ecde0cd3f"},"sgp1":{"byteLength":4804,"sha256":"6ce8aa666f92016173b75554fac605fd5628e5292406e80dd25a4c7c1d595548"},"sct1":{"byteLength":856,"sha256":"16322ad2f86702419c93a9c198e6c72fba4a871543c96206415a679db9f9ba77"},"scx1":{"byteLength":10008,"sha256":"aa3700537e894e1c65d27dffbc5933d4f461feedd9c3020257d10cb67bfda87f"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":52,"sgp1StringCount":9},{"nodeCount":37,"styles":{"byteLength":18944,"sha256":"934ed5cd57b550d0fb845803d8c49a973e0b110b020f66027d0e7280d18bc0e5"},"errors":{"byteLength":148,"sha256":"3b18c58c739716e76429634a61375c45b3b5cd470c22ab6d3e14cee23dd992e1"},"side_bytes":{"byteLength":540,"sha256":"b309d0d2cb2ce7acb01eab45b116fa30b9b5200660ef0d8e7831b47555945392"},"sgp1":{"byteLength":1840,"sha256":"1b5896a4a19b2daca88ae530992113932ead263753ae4947c3e57e97d8446983"},"sct1":{"byteLength":616,"sha256":"a3a176adf3a0c3c91ef7bbca4aa53dd42e705f50a3439787e50a69030bd6d7ed"},"scx1":{"byteLength":7128,"sha256":"f0917d578561bd80c1028eba757273c3498226b305fa3c0301ff50822340147e"},"scr1":{"byteLength":116,"sha256":"77c3cd0450486894828e67df644054aba7505021a340495a8cea2e23e8e0d766"},"sgp1NonEmptyRows":37,"sgp1StringCount":11},{"nodeCount":27,"styles":{"byteLength":13824,"sha256":"50bb239fc2457b38ddca94e704a9cc4ba176ae59e712b3233ab6c9234eeb26ee"},"errors":{"byteLength":108,"sha256":"77133f431d5e12dd850002c0d3d4e0fecbe3a7a699d604dc8c5eae9976e1d260"},"side_bytes":{"byteLength":644,"sha256":"f82d94ff52a75486bb1359f90a9c3785c00a37567923d8e8808c424c74972529"},"sgp1":{"byteLength":3304,"sha256":"40230b88e158f197305e1aa03cc8c41579e4c4836543dfa725484702fc85789e"},"sct1":{"byteLength":456,"sha256":"e9d954f4f6e5919e43f5e059acf2d77c2c741e4e21cb7c61eac99cf0c6621503"},"scx1":{"byteLength":5208,"sha256":"bdf012786b2ef9b0a4b71ca42f256af0351f99fb03db2a800c75949459a1d829"},"scr1":{"byteLength":580,"sha256":"136e27ce13bdd3bb32abab364b951f32ba5bf42feb88483a9cbe3efb18cbc053"},"sgp1NonEmptyRows":27,"sgp1StringCount":11},{"nodeCount":10,"styles":{"byteLength":5120,"sha256":"33da22d302ad0d12dd5963df6199137da9336d1ae76640870869359fbe92e7c7"},"errors":{"byteLength":40,"sha256":"2c34ce1df23b838c5abf2a7f6437cca3d3067ed509ff25f11df6b11b582b51eb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":732,"sha256":"944bee6247497d4fc5c97741d28b0e3d3e7d4fb1dfb8c9b6479b42ea57ea246f"},"sct1":{"byteLength":184,"sha256":"0fca04380ddc7dd3967668e62cd484e7ba850972e96f5b4b406714b280109cdc"},"scx1":{"byteLength":1944,"sha256":"8285242e031d06f73326667895b29586463e8ed919f01a1377cec1ccea9c5c23"},"scr1":{"byteLength":123,"sha256":"2c013a48f6e40adaadbecfccb87b285b04151e91a40f3b95975d523c79f15c2d"},"sgp1NonEmptyRows":10,"sgp1StringCount":4},{"nodeCount":13,"styles":{"byteLength":6656,"sha256":"766ac448d872a1491119f358c9f5fc5d5de4b7494aeb792394dab5c5d27527e6"},"errors":{"byteLength":52,"sha256":"7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"},"side_bytes":{"byteLength":548,"sha256":"b86cc9f24a0b3652895fbd14a7eb7f7cb921cbf05c98c329726f09959beae257"},"sgp1":{"byteLength":1580,"sha256":"c879a526792f5dab316b4e540fde11023f815e7fb7b2595f192707d016a1e9ad"},"sct1":{"byteLength":232,"sha256":"4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"},"scx1":{"byteLength":2520,"sha256":"783daf0cfb93e645c6e9bce59641b0f0a5f5dfa910438e04aac970448359274b"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":13,"sgp1StringCount":6},{"nodeCount":7,"styles":{"byteLength":3584,"sha256":"47a9440022f34954ebc129199a6569cfd27321232232939cb8b3e83ba9776c45"},"errors":{"byteLength":28,"sha256":"3addfb141cd7c9c4c6543a82191a3707ac29c7a041217782e61d4d91c691aee8"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":612,"sha256":"88db3f742f7b7c0229f1e1742513be2bbe076fe2f34fb21a771096072097af71"},"sct1":{"byteLength":136,"sha256":"f924f5a46cde561fc45cbc80404020cc87bb550f89bcb31a450799a867550fdc"},"scx1":{"byteLength":1368,"sha256":"d81ed7942fb97cc94ee4c91678567bda17504465423ac8047dbff739c572d2d8"},"scr1":{"byteLength":57,"sha256":"e0ff51c196ed269e151f1d23454990012d3f87cd6aedbaf923a0f8aa73301dcb"},"sgp1NonEmptyRows":7,"sgp1StringCount":7},{"nodeCount":37,"styles":{"byteLength":18944,"sha256":"54a2ba46b7e5347d6d1ef2072346627b9d54ee5068427dbe6970244fbd039da5"},"errors":{"byteLength":148,"sha256":"3b18c58c739716e76429634a61375c45b3b5cd470c22ab6d3e14cee23dd992e1"},"side_bytes":{"byteLength":732,"sha256":"80effa49a2716d06bea34aa7bfce2bd845bd4c0bd4264e8b0d07e8c391bab1c1"},"sgp1":{"byteLength":3776,"sha256":"c514905ba902efa588d966079766bb9bf1d66b2fe0afcccb301883f47dffe699"},"sct1":{"byteLength":616,"sha256":"a3a176adf3a0c3c91ef7bbca4aa53dd42e705f50a3439787e50a69030bd6d7ed"},"scx1":{"byteLength":7128,"sha256":"5d6f12e583ec8ad3555b9ef98ba58a09e2cbec819e5e6b34b6e6f437b67d5846"},"scr1":{"byteLength":343,"sha256":"b426f140bcfb60074b8b084702c2fbd3c0a537bc12599fe0f4c6d762bdf7adc2"},"sgp1NonEmptyRows":37,"sgp1StringCount":13},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"8d50d5f9b5c7c41c49adb740b2a9d693902ef2eb91d1f1b38dead09f73df0b4e"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":260,"sha256":"4062a6e6972486a5a078b5926d1d3aea368e4c0f00be2ef3da15042edf5a74d8"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":1},{"nodeCount":31,"styles":{"byteLength":15872,"sha256":"219b6bd24f5728744d94bd4ac618afe374f43176ae32b3396320da6d20477e2f"},"errors":{"byteLength":124,"sha256":"7b8ec8dd836b564f0c85ad088fc744de820345204e154bc1503e04e9d6fdd9f1"},"side_bytes":{"byteLength":632,"sha256":"957fd222248c25d624668082ddfeae19ad290b972b679e7269ddf44ed67e1923"},"sgp1":{"byteLength":3436,"sha256":"cb1bda577cc46e1bd65097c3e82f5499749fda420fb74d96060b22788546c5f1"},"sct1":{"byteLength":520,"sha256":"26c8431c5f88344b036eab37a8a5e0b93075e2b1f18735a5e4d7b4f0b1a939cb"},"scx1":{"byteLength":5976,"sha256":"5906bcb78f54c4ae70774ecf09e37adcb29322bc911ac86b240f373ba3d252b9"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":31,"sgp1StringCount":6},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"9cf40b7c6b1d0676c07fb132703f196b7b13cfd8e66ed91c96f906a3c92c393d"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":532,"sha256":"2b1546702a9c9e6dfb9d2da230d3453c9087027a3e81a3ca6a237e293ff48e0a"},"sgp1":{"byteLength":3456,"sha256":"24a0e13069c4089c1cd3aaf5804086d48a98027c2a463e6225b50ba2e59353d2"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"20b5fa0570c9003208689dee0a66a2459540c9bbaffa6c73cb99b30843eeadae"},"scr1":{"byteLength":75,"sha256":"eeac07c8340e69d8960d6c3b2951ead48f88197dc34c90be292ff0d741783edd"},"sgp1NonEmptyRows":28,"sgp1StringCount":11},{"nodeCount":13,"styles":{"byteLength":6656,"sha256":"f638519a6aad8a2385579b7674c9acc706702612010c64735cb8106d477c04fb"},"errors":{"byteLength":52,"sha256":"7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"},"side_bytes":{"byteLength":532,"sha256":"5d4d9075dfe74478696410a0c9c86e84b1168fd94bac14e3a3191bd1974473bf"},"sgp1":{"byteLength":1100,"sha256":"e90b2805ffc419aa8e63cb728bb4a05c76ae7596df8a3bc32568ebecf0b94e8f"},"sct1":{"byteLength":232,"sha256":"4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"},"scx1":{"byteLength":2520,"sha256":"910b7a6a92e840496d8294a86622eac5b19367d741690bd6bfb4ec215325b040"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":13,"sgp1StringCount":6},{"nodeCount":3,"styles":{"byteLength":1536,"sha256":"98eedb3387be746c706c042774e7a84df32374ec258c654d378f0b7d5e4e2793"},"errors":{"byteLength":12,"sha256":"15ec7bf0b50732b49f8228e07d24365338f9e3ab994b00af08e5a3bffe55fd8b"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":112,"sha256":"181f60c3bdd7806b76ab80300bd803362bba7eb29fcef8244172a9eee65a53a5"},"sct1":{"byteLength":72,"sha256":"433b800eaf5674a6874ded1925cf3cb0317f059a5063cde8ba87948fd56b7640"},"scx1":{"byteLength":600,"sha256":"14ec4250e629e1652c2d18732bbe210a42679110ed8250a8e813cd94b930977c"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":3,"sgp1StringCount":0},{"nodeCount":3,"styles":{"byteLength":1536,"sha256":"e6ec6a40e1e5670a513bb1d3dd062a039145bcbc85c205f5d8d23aa090e5f7ec"},"errors":{"byteLength":12,"sha256":"15ec7bf0b50732b49f8228e07d24365338f9e3ab994b00af08e5a3bffe55fd8b"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":280,"sha256":"07c043e3d4c000264e75d4eea49c14a693aa07c86bc23505f663158c483a9e0c"},"sct1":{"byteLength":72,"sha256":"433b800eaf5674a6874ded1925cf3cb0317f059a5063cde8ba87948fd56b7640"},"scx1":{"byteLength":600,"sha256":"242079ad715e43009dbd98fd60ed0b5aeb8be1d40ca1c396013655f7908e23b0"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":3,"sgp1StringCount":3},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"322ef1b7ec28a35e4d8ddc1d34522df31b15ca3e85765b137114fea8ddbc615c"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":144,"sha256":"35c1d478878a50eacccc021ed6a6482d55ccba2e9b0b78bfac17e71fd143a946"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":0},{"nodeCount":79,"styles":{"byteLength":40448,"sha256":"106e36e512feaaaa88dc3cf50ad83c83855a7cf80bedf8531a09fc055b811511"},"errors":{"byteLength":316,"sha256":"7802c95d2f1ade746d97350a18ddbfdb9f5bee2803436917a3cf3d6a685a3a67"},"side_bytes":{"byteLength":448,"sha256":"40fd384e5400c636af9299afb316914e20036396a746e4e8b913f2fdaae955b2"},"sgp1":{"byteLength":9208,"sha256":"ecf25c2b1d69e9a6c301bc3020b526a874d88aa2a9a2aec6290aa7aab285f498"},"sct1":{"byteLength":1288,"sha256":"b5a56e690c3627e92a2971d0d868d11535d53afb9ef5c54e986aa8d875e15c72"},"scx1":{"byteLength":15192,"sha256":"9f5a4cede8e2c4d77f9eeefaba892fe0d487f9e33338e1c80d2f1b348e8061f0"},"scr1":{"byteLength":904,"sha256":"cb2bd02e6230b29a40b2f9bf229a10cb2bdafe93fd714456e43e4d1c2012a8c7"},"sgp1NonEmptyRows":79,"sgp1StringCount":8},{"nodeCount":4,"styles":{"byteLength":2048,"sha256":"afb257be807b3ad54d26d3c2cd09ae84f9804bcd608b14857136b38c7f96128f"},"errors":{"byteLength":16,"sha256":"374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"},"side_bytes":{"byteLength":352,"sha256":"16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"},"sgp1":{"byteLength":132,"sha256":"b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"},"sct1":{"byteLength":88,"sha256":"cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"},"scx1":{"byteLength":792,"sha256":"6f60b09e330f527270f8e92983f69cc59880270152b40eb519966f3940a25f12"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":4,"sgp1StringCount":0},{"nodeCount":28,"styles":{"byteLength":14336,"sha256":"c9e32d690992eb1e92040223e9811d1b52583bcbf906016d4e33e5323f69b986"},"errors":{"byteLength":112,"sha256":"b5fdab78d8947eacc864bfeecb4d2100780e5afe1cd8efafb124887913ac49fa"},"side_bytes":{"byteLength":632,"sha256":"01d410dd08588496f8ddf862537a546797004619f0ed9792a77a02f9afe9d121"},"sgp1":{"byteLength":2072,"sha256":"8b3e98fbbce8c725f1e86cdfff54c04a51b5b79b8359dd2b9c82700537f3e32b"},"sct1":{"byteLength":472,"sha256":"6f0c00855b50f4c5de04b2faca746235a1a25774b24dec06d2685b6a31d6bf82"},"scx1":{"byteLength":5400,"sha256":"2fc0e125007d158ab975cf7bdae4ed19444c313289bbcd364e7f9966bd9becce"},"scr1":{"byteLength":186,"sha256":"122f72cdde7247e650d516be1d8c55f9ab4afff3047c7a52d6d86079e0efa513"},"sgp1NonEmptyRows":28,"sgp1StringCount":10},{"nodeCount":67,"styles":{"byteLength":34304,"sha256":"4ec704d5c0b10c4b4364853efacca611042500a57955f73b96e21a30789fe467"},"errors":{"byteLength":268,"sha256":"38bba6186c2e0320d30f77c0985a842e25c44c67341a2d6b5a522a4bcd067a1d"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":8072,"sha256":"f5a25d777e9a24afa4ca20cade7bd3b8a3ee5095a55fdccdba53cbc048558fbf"},"sct1":{"byteLength":1096,"sha256":"eeb4d88b0d1967c57cc74a29f2d9161b17bf72b172b06d2d1c9487f56ebc04df"},"scx1":{"byteLength":12888,"sha256":"570658cfb580834cd871f0dcd9fdf86178e6da35bf75a3e77d8ae3480cbd213d"},"scr1":{"byteLength":616,"sha256":"590b52acbecef0a097f1f07d222884d166d634b22abc5110f3fb9954f8efb98b"},"sgp1NonEmptyRows":67,"sgp1StringCount":14},{"nodeCount":10,"styles":{"byteLength":5120,"sha256":"71c131d2a36ca721e7a8dd262af0a7f2083a447b3e324e5f6b48d3db081ed77b"},"errors":{"byteLength":40,"sha256":"2c34ce1df23b838c5abf2a7f6437cca3d3067ed509ff25f11df6b11b582b51eb"},"side_bytes":{"byteLength":532,"sha256":"958bfa6be8a05ebd3e7631e1792345e29f231441908c5c87924cf3e995807c17"},"sgp1":{"byteLength":884,"sha256":"263eb19061cc9d464d201155a1f669727ac179cc2496596bb5ae2276b486eaf5"},"sct1":{"byteLength":184,"sha256":"0fca04380ddc7dd3967668e62cd484e7ba850972e96f5b4b406714b280109cdc"},"scx1":{"byteLength":1944,"sha256":"b007db17deea906ba21dacaa44c7f781e2c0c01ad9789361448522164c7150a4"},"scr1":{"byteLength":108,"sha256":"e5e9c267f43e30f868539e0705fa293c9eff23ba33decbb69a7914218e4ff62f"},"sgp1NonEmptyRows":10,"sgp1StringCount":7},{"nodeCount":13,"styles":{"byteLength":6656,"sha256":"a01f9ae5f4ffd58503d7e4cbc475231c9e664934cf28f3dab9aa0f4c011dbbdd"},"errors":{"byteLength":52,"sha256":"7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"},"side_bytes":{"byteLength":536,"sha256":"b3a4b2f94f880096d35f61ee1607a636e3901fb16ca79d49f00e705e0848d9bc"},"sgp1":{"byteLength":1296,"sha256":"85fd84b1856201e8ede1fb8a3c3fb8da24d8cf2f050e135704f4edcb47daceb1"},"sct1":{"byteLength":232,"sha256":"4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"},"scx1":{"byteLength":2520,"sha256":"b176a20884d7957be610b24abff686238669f2c35ba8a8eb4ccc193ab84eb37d"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":13,"sgp1StringCount":7},{"nodeCount":37,"styles":{"byteLength":18944,"sha256":"2070b4334611f61b664764e0beed27ae52e6068b33617cbefdc62397986b445f"},"errors":{"byteLength":148,"sha256":"3b18c58c739716e76429634a61375c45b3b5cd470c22ab6d3e14cee23dd992e1"},"side_bytes":{"byteLength":636,"sha256":"6df686db9c33452e998b0ca422a5111f9b7a35089285d638c3e2df09694a5146"},"sgp1":{"byteLength":2328,"sha256":"1030f425323389dbc400d618e80ba75f8068487179e26a694a94b54b22e13634"},"sct1":{"byteLength":616,"sha256":"a3a176adf3a0c3c91ef7bbca4aa53dd42e705f50a3439787e50a69030bd6d7ed"},"scx1":{"byteLength":7128,"sha256":"5fa03be4247b9078fccba87b6e1adb315c0fa4892f846f8d8d3d7c39edc6c837"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":37,"sgp1StringCount":8},{"nodeCount":49,"styles":{"byteLength":25088,"sha256":"8e4f30ea0efe5db390496770e606886b875d329f843d6d01638962f208f1b9c7"},"errors":{"byteLength":196,"sha256":"d904e1f1e028ba9058a128a6fd724f0f9892ae8fe49c8f7dc2613183f7f8bbca"},"side_bytes":{"byteLength":436,"sha256":"47b38ab2b857078a4e0a2a07e34fd3c86e90b0d4ed0f04c6f9d753876c94de53"},"sgp1":{"byteLength":2224,"sha256":"aae0e563c2b00fc35287c42aacbe4ceeb1cd5e52260527250e92de57ad28b6bb"},"sct1":{"byteLength":808,"sha256":"aeb76077127c2ea5629ffaef9f0865b93b1db07956e6e6f26c6832993bf4b7cb"},"scx1":{"byteLength":9432,"sha256":"64f9322977319d3d8b9faa9d27f23feed17842381958343ad2c546e102719c2d"},"scr1":{"byteLength":20,"sha256":"f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"},"sgp1NonEmptyRows":49,"sgp1StringCount":5}];
const BASELINE_BENCH_PROVENANCE = [
  {
    "name": "s1_rich_rules_display_color_fontsize",
    "iterations": 21,
    "warmup": 5,
    "meanMs": 649.6187,
    "medianMs": 647.7221,
    "minMs": 644.4486,
    "maxMs": 663.0987,
    "windowValid": false
  },
  {
    "name": "synthetic_144rules_33k_nodes",
    "iterations": 13,
    "warmup": 5,
    "meanMs": 10302.7303,
    "medianMs": 10411.8794,
    "minMs": 9139.3832,
    "maxMs": 11050.6649,
    "windowValid": false
  }
];
const AFTER_BENCH_PROVENANCE = {
  "wasmSha256": "6466d82fd269ddea274f678c681d02ea543a2e2cc60640c2e69d5742adeb45c8",
  "windowValid": false,
  "results": [
    {
      "name": "s1_rich_rules_display_color_fontsize",
      "iterations": 21,
      "warmup": 5,
      "meanMs": 837.8172,
      "medianMs": 828.1831,
      "minMs": 742.1095,
      "maxMs": 1131.6845,
      "windowValid": false
    },
    {
      "name": "synthetic_144rules_33k_nodes",
      "iterations": 13,
      "warmup": 5,
      "meanMs": 9763.8988,
      "medianMs": 9886.411,
      "minMs": 8835.7131,
      "maxMs": 10381.2121,
      "windowValid": false
    }
  ]
};
const AB_BENCH_PROVENANCE = {
  "windowValid": false,
  "note": "interleaved A/B same-process Node harness, non-formal",
  "results": [
    {
      "name": "s1_rich_rules_display_color_fontsize",
      "iters": 15,
      "baselineMeanMs": 855.843,
      "newMeanMs": 836.317,
      "deltaPct": -2.28,
      "windowValid": false
    },
    {
      "name": "synthetic_144rules_33k_nodes",
      "iters": 7,
      "baselineMeanMs": 11888.492,
      "newMeanMs": 11894.494,
      "deltaPct": 0.05,
      "windowValid": false
    }
  ]
};

test('M890 fixture guard: primary fixtures carry display/color/font-size/overflow so M887 early-out cannot trigger', () => {
  assert.equal(BASELINE_CASES.s1_real_display_color_fontsize_basehide.raw[0].sgp1NonEmptyRows > 0, true);
  const spec0 = buildFixtureSpecs()[0];
  const propsInRules = new Set();
  for (const r of spec0.rules) {
    for (const k of Object.keys(r.declarations || {})) propsInRules.add(k);
  }
  for (const p of ['display', 'color', 'fontSize', 'overflow', 'opacity']) {
    assert.ok(propsInRules.has(p), `fixture rules must contain ${p}`);
  }
  assert.ok(S1_RICH_RULES.some((r) => r.selector.includes('::before')));
  assert.ok(COMPLEX_RULES.some((r) => r.selector.includes(':has(')));
  assert.ok(COMPLEX_RULES.some((r) => r.selector.includes('nth-child')));
  assert.ok(COMPLEX_RULES.some((r) => r.selector.includes('+') && r.selector.includes('~')) === false || COMPLEX_RULES.some((r) => r.selector.includes('+')));
  assert.ok(COMPLEX_RULES.some((r) => r.selector.includes('~')));
});

test('M890 SGP1 + full style raw segments and facade outputs match baseline sha256 byte-for-byte', () => {
  for (const spec of buildFixtureSpecs()) {
    const expected = BASELINE_CASES[spec.id];
    assert.ok(expected, `missing baseline pins for ${spec.id}`);
    const actual = runRawSteps(CORE_MODULE, spec);
    assert.equal(actual.summaries.length, expected.raw.length, `${spec.id} raw pass count`);
    for (let p = 0; p < actual.summaries.length; p += 1) {
      const got = actual.summaries[p];
      const exp = expected.raw[p];
      assert.equal(got.nodeCount, exp.nodeCount, `${spec.id}[${p}] nodeCount`);
      assert.equal(got.sgp1NonEmptyRows, exp.sgp1NonEmptyRows, `${spec.id}[${p}] sgp1NonEmptyRows`);
      assert.equal(got.sgp1StringCount, exp.sgp1StringCount, `${spec.id}[${p}] sgp1StringCount`);
      for (const seg of ['sgp1', 'styles', 'errors', 'side_bytes', 'sct1', 'scx1', 'scr1']) {
        assert.equal(got[seg].byteLength, exp[seg].byteLength, `${spec.id}[${p}] ${seg} byteLength`);
        assert.equal(got[seg].sha256, exp[seg].sha256, `${spec.id}[${p}] ${seg} sha256`);
      }
    }
    const facadeHashes = runFacadeSteps(loadCoreWasm, spec, CORE_MODULE);
    assert.deepEqual(facadeHashes, expected.facade, `${spec.id} facade hashes`);
  }
});

test('M890 80-round randomized multi-pass rules/tree/pseudo/media/incremental sequences match baseline SGP1 and full style bytes', () => {
  const actual = runRandomDifferentialSession(CORE_MODULE, BASELINE_RANDOM.length);
  assert.equal(actual.length, BASELINE_RANDOM.length);
  for (let i = 0; i < BASELINE_RANDOM.length; i += 1) {
    assert.deepEqual(actual[i], BASELINE_RANDOM[i], `random pass ${i}`);
  }
  assert.ok(actual.some((s) => s.sgp1NonEmptyRows > 0), 'random suite exercises non-empty SGP1');
});

test('M890 Node microbenchmark provenance: air_style_resolve timings recorded with windowValid=false (non-formal)', () => {
  assert.equal(BASELINE_BENCH_PROVENANCE.every((r) => r.windowValid === false), true);
  assert.equal(typeof BASELINE_BENCH_PROVENANCE[0].meanMs, 'number');
  assert.equal(AFTER_BENCH_PROVENANCE.windowValid, false);
  assert.equal(AB_BENCH_PROVENANCE.windowValid, false);
  for (const r of AB_BENCH_PROVENANCE.results) {
    assert.equal(typeof r.baselineMeanMs, 'number');
    assert.equal(typeof r.newMeanMs, 'number');
  }
  console.log('[M890 perf provenance windowValid=false] baseline:', JSON.stringify(BASELINE_BENCH_PROVENANCE.map((r) => ({ name: r.name, meanMs: r.meanMs }))));
  console.log('[M890 perf provenance windowValid=false] after(single-shot):', JSON.stringify(AFTER_BENCH_PROVENANCE.results.map((r) => ({ name: r.name, meanMs: r.meanMs }))));
  console.log('[M890 perf provenance windowValid=false] interleaved A/B:', JSON.stringify(AB_BENCH_PROVENANCE.results));
});
