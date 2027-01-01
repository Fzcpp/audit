/**
 * M887 SVGPAINTEARLY: `build_svg_paint_rows` early-out byte-parity suite.
 *
 * In `crates/audit-style-kernel/src/svg_paint.rs`, `build_svg_paint_rows` skips
 * building a second `SelectorIndex` and re-matching every element/pseudo when
 * NO rule declaration (any rule/media/pseudo branch) and NO node inline
 * declaration normalizes into `SVG_PAINT_PROP_NAMES`. In that case SGP1 has
 * zero entries on every node and an empty string pool.
 *
 * Every expectation below was captured from the committed baseline core wasm
 * (sha256 9e589326b46616cceb97f8ca5965042cd83fbf10a633d3ca6faf6c54e95553c4,
 * 3,023,847 B) before the Rust edit. Both raw session C ABI outputs
 * (StyleRecord v2 words `styles`, `errors`, `side_bytes` UST1, SGP1, SCT1,
 * SCX1, SCR1) and `createStyleKernelResolver` full facade outputs are pinned
 * by exact byte length and sha256 so any early-out that swallows a real
 * declaration (fill/stroke/color/display/fontSize/opacity/inline `FILL`/
 * `!important`/vendor prefix/custom property `var()` dependency/UA defaults)
 * fails immediately.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { mergeApr1Rules } from '../../src/air-style/kernel-rules.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const BASELINE_WASM_SHA256_FOR_PROVENANCE = '9e589326b46616cceb97f8ca5965042cd83fbf10a633d3ca6faf6c54e95553c4';
const CORE_WASM_BYTES = fs.readFileSync(CORE_WASM_PATH);
const CORE_MODULE = new WebAssembly.Module(new Uint8Array(CORE_WASM_BYTES));

function freshCore() {
  const inst = new WebAssembly.Instance(CORE_MODULE, {});
  return { exports: inst.exports, memory: inst.exports.memory };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The 50 names in SVG_PAINT_PROP_NAMES (svg_paint.rs). Duplicated deliberately
// so this test pins the exact expected surface independently of the Rust code.
const EXPECTED_SVG_PAINT_PROP_NAMES = Object.freeze([
  'fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
  'stroke-miterlimit', 'fill-rule', 'clip-rule', 'stop-color', 'stop-opacity',
  'flood-color', 'flood-opacity', 'lighting-color', 'vector-effect', 'paint-order',
  'opacity', 'color', 'visibility', 'clip-path', 'mask', 'filter',
  'marker-start', 'marker-mid', 'marker-end', 'cursor', 'display', 'overflow',
  'pointer-events', 'mix-blend-mode', 'text-decoration', 'font-variant-numeric',
  'shape-rendering', 'text-rendering', 'image-rendering', 'color-interpolation',
  'color-rendering', 'dominant-baseline', 'alignment-baseline', 'baseline-shift',
  'font-size', 'font-family', 'font-weight', 'font-style', 'letter-spacing',
  'word-spacing', 'text-anchor',
]);

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const TREE_OPTIONS = Object.freeze({
  viewport: VIEWPORT,
  schemaRev: 3,
  uaDefaults: true,
  safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  media: {
    pointer: 'fine',
    hover: 'hover',
    anyPointer: 'fine',
    anyHover: 'hover',
    prefersReducedMotion: 'no-preference',
    aspectRatio: 0,
  },
});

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
  return {
    tagName,
    nodeType: 1,
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attributes || {},
    style: opts.style || {},
    __pseudoElements: opts.pseudoElements || undefined,
    textContent: opts.textContent || '',
    childNodes: opts.children || [],
  };
}

function s1NoTablePropTree(cardCount = 1500) {
  const cards = [];
  for (let c = 0; c < cardCount; c += 1) {
    cards.push(el('DIV', {
      className: `card accent-${'abcd'[c % 4]}`,
      children: [
        el('SPAN', { className: 'title', textContent: `Title ${c}` }),
        el('SPAN', { className: 'num', textContent: String(c) }),
      ],
    }));
  }
  return doc([el('DIV', { id: 'stage', className: 'stage', children: cards })]);
}

const NINE_NO_TABLE_PROP_RULES = [
  { selector: 'html, body', declarations: { margin: '0', padding: '0', backgroundColor: '#0d121c' } },
  { selector: '#stage', declarations: { position: 'fixed', width: '1280px', backgroundColor: '#1a1a1a' } },
  { selector: '.card', declarations: { width: '108px', height: '56px', margin: '3px', backgroundColor: '#1e3a5f', borderRadius: '8px' } },
  { selector: '.card::before', declarations: { content: '"卡"', position: 'absolute', backgroundColor: '#223344' } },
  { selector: '.card.accent-a', declarations: { backgroundColor: '#4c1d95', borderColor: '#a78bfa' } },
  { selector: '.card.accent-b', declarations: { backgroundColor: '#7c2d12', borderColor: '#fbbf24' } },
  { selector: '.card.accent-c', declarations: { backgroundColor: '#064e3b', borderColor: '#34d399' } },
  { selector: '.card.accent-d', declarations: { backgroundColor: '#7f1d1d', borderColor: '#fca5a5' } },
  { selector: '.card .title', declarations: { lineHeight: '16px', textAlign: 'center' } },
];

// Real s1-dense-cards <style> rules (9 rules) + HUD inline colors/font sizes:
// these DO contain table props (overflow, font-family, color, font-size, opacity)
// so the early-out must NOT swallow them.
const REAL_S1_STYLE_RULES = [
  { selector: 'html, body', declarations: { margin: '0', padding: '0', width: '100%', height: '100%', overflow: 'hidden', backgroundColor: '#0d121c', fontFamily: 'SimHei, Arial, sans-serif' } },
  { selector: '#stage', declarations: { position: 'fixed', left: '0', top: '150px', width: '1280px', height: '570px', padding: '8px', boxSizing: 'border-box', display: 'flex', flexWrap: 'wrap', alignContent: 'flex-start', overflow: 'hidden' } },
  { selector: '.card', declarations: { width: '108px', height: '56px', margin: '3px', borderRadius: '8px', boxSizing: 'border-box', position: 'relative', backgroundColor: '#1e3a5f', border: '1px solid #3b6ea5', padding: '8px 6px 4px 10px', color: '#e8eef8', fontSize: '12px', lineHeight: '16px', overflow: 'hidden', whiteSpace: 'nowrap' } },
  { selector: '.card::before', declarations: { content: '"卡"', position: 'absolute', right: '4px', top: '2px', fontSize: '9px', lineHeight: '12px', color: '#7dd3fc', backgroundColor: 'rgba(8,18,32,0.65)', borderRadius: '4px', padding: '0 3px' } },
  { selector: '.card.accent-a', declarations: { backgroundColor: '#4c1d95', borderColor: '#a78bfa' } },
  { selector: '.card.accent-b', declarations: { backgroundColor: '#7c2d12', borderColor: '#fbbf24' } },
  { selector: '.card.accent-c', declarations: { backgroundColor: '#064e3b', borderColor: '#34d399' } },
  { selector: '.card.accent-d', declarations: { backgroundColor: '#7f1d1d', borderColor: '#fca5a5' } },
  { selector: '.card .title', declarations: { lineHeight: '16px' } },
];

function realS1LikeTree(cardCount = 2000) {
  const cards = [];
  for (let c = 0; c < cardCount; c += 1) {
    cards.push(el('DIV', {
      className: `card accent-${'abcd'[c % 4]}`,
      style: c % 20 === 0 ? { fontSize: '13px' } : {},
      children: [el('SPAN', { textContent: String(c) }), el('SPAN', { textContent: 'ok' })],
    }));
  }
  const hud = el('DIV', {
    id: 'hud',
    style: { position: 'fixed', left: '12px', top: '12px', color: '#ffffff', fontSize: '13px', fontFamily: 'SimHei, Arial', opacity: '0.95' },
    children: [el('SPAN', { textContent: 'seq', style: { color: '#7dd3fc' } })],
  });
  const meter = el('DIV', { id: 'meter', style: { opacity: '0.72', width: '64px' } });
  return doc([
    hud,
    el('BUTTON', { id: 'btn', style: { color: '#ffffff', fontSize: '14px', fontWeight: '700' } }),
    meter,
    el('DIV', { id: 'stage', children: cards }),
  ]);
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

function canonicalNodeIndex(nodes) {
  const map = new Map();
  nodes.forEach((n, i) => map.set(n, i));
  return (n) => (map.has(n) ? map.get(n) : -1);
}

function canonJsonValue(value, nodeIndexOf) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint32Array || Array.isArray(value)) {
    return Array.from(value, (x) => canonJsonValue(x, nodeIndexOf));
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries(), ([k, v]) => [
      typeof k === 'object' && k !== null && nodeIndexOf(k) >= 0 ? nodeIndexOf(k) : k,
      canonJsonValue(v, nodeIndexOf),
    ]);
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return entries;
  }
  if (ArrayBuffer.isView(value)) return Array.from(value);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (key === 'node' || key === 'parentNode') continue;
    const v = value[key];
    if (typeof v === 'function') continue;
    out[key] = key === 'nodeIndex' || key === 'index' ? v : canonJsonValue(v, nodeIndexOf);
  }
  return out;
}

function hashFacadeSnapshot(resolver, root, out, pseudoElements) {
  const nodes = collectNodes(root);
  const nodeIndexOf = canonicalNodeIndex(nodes);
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
  };
  return hashText(JSON.stringify(payload));
}

function buildRawTreeBytes(root, treeOptions = {}) {
  return encodeTreeV2(root, { ...TREE_OPTIONS, ...treeOptions });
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
  if (segs.sgp1.length >= 48) {
    const dv = new DataView(segs.sgp1.buffer, segs.sgp1.byteOffset, segs.sgp1.byteLength);
    assert.equal(dv.getUint32(0, true), 0x31504753, 'SGP1 magic');
    assert.equal(dv.getUint32(3 * 4, true), nodeCount, 'SGP1 nodeCount');
    let nonEmptyRows = 0;
    for (let i = 0; i < nodeCount; i += 1) {
      if (dv.getUint32(48 + i * 8 + 4, true) > 3) nonEmptyRows += 1;
    }
    summary.sgp1NonEmptyRows = nonEmptyRows;
  } else {
    summary.sgp1NonEmptyRows = -1;
  }
  return { segments: segs, summary };
}

function stageBytes(ex, memory, bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) assert.notEqual(ptr, 0, 'air_style_input_ensure');
  if (bytes.length > 0) new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function runRawPasses(rawSteps, { treeOptions = {}, includeBaseHide = false } = {}) {
  const core = freshCore();
  const ex = core.exports;
  const memory = core.memory;
  const handle = ex.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    const out = [];
    let currentApr1 = null;
    let currentTreeBytes = null;
    for (const step of rawSteps) {
      if (step.rules !== undefined || step.apr1Bytes !== undefined || currentApr1 === null) {
        let apr1 = step.apr1Bytes || encodeKernelRules(step.rules || []);
        if (includeBaseHide || step.includeBaseHide) apr1 = mergeApr1Rules(apr1).bytes;
        currentApr1 = apr1;
        const ptr = stageBytes(ex, memory, currentApr1);
        assert.equal(ex.air_style_register_rules(handle, ptr, currentApr1.length), 0, 'register_rules');
      }
      if (step.root !== undefined || step.treeBytes !== undefined || currentTreeBytes === null) {
        currentTreeBytes = step.treeBytes || buildRawTreeBytes(step.root, { ...treeOptions, ...(step.treeOptions || {}) });
        const ptr = stageBytes(ex, memory, currentTreeBytes);
        assert.equal(ex.air_style_set_tree(handle, ptr, currentTreeBytes.length), 0, 'set_tree');
      }
      assert.equal(ex.air_style_resolve(handle) >>> 0, 0, 'resolve');
      out.push(readRawSegments(ex, memory, handle).summary);
    }
    return out;
  } finally {
    ex.air_style_session_free(handle);
  }
}

function runFacadePasses(passes, { rules, includeBaseHideRules = true, pseudoElements, uaDefaults } = {}) {
  const core = freshCore();
  const precompiledRules = Array.isArray(rules) ? encodeKernelRules(rules) : rules;
  const resolver = createStyleKernelResolver({
    core,
    precompiledRules,
    includeBaseHideRules,
    ...(pseudoElements ? { pseudoElements } : {}),
    ...(uaDefaults !== undefined ? { uaDefaults } : {}),
  });
  try {
    return passes.map((p) => {
      const out = resolver.resolveTree(p.root, { viewport: p.viewport || VIEWPORT });
      return hashFacadeSnapshot(resolver, p.root, out, p.pseudoElements || pseudoElements);
    });
  } finally {
    resolver.dispose();
  }
}

function buildCases() {
  const pBefore = ['::before'];
  const pBoth = ['::before', '::after'];
  return [
    {
      id: 'no_table_props_s1_like_9rules_multi_node',
      earlyOut: true,
      rawSteps: [
        { rules: NINE_NO_TABLE_PROP_RULES, root: s1NoTablePropTree(1500), treeOptions: { pseudoElements: pBefore } },
      ],
      facade: {
        rules: NINE_NO_TABLE_PROP_RULES,
        pseudoElements: pBefore,
        passes: [{ root: s1NoTablePropTree(1500), pseudoElements: pBefore }],
      },
    },
    {
      id: 'no_table_props_empty_rules_ua_defaults_hidden_inputs',
      earlyOut: true,
      rawSteps: [{
        rules: [],
        root: doc([
          el('DIV', { attributes: { hidden: '' }, children: [el('SPAN'), el('STRONG'), el('h1'), el('rect'), el('button')] }),
          el('p', { style: { margin: '4px', '--fill': 'red', '--stroke-width': '2px' } }),
        ]),
        treeOptions: { pseudoElements: pBefore },
      }],
      facade: {
        rules: [],
        pseudoElements: pBefore,
        passes: [{
          root: doc([
            el('DIV', { attributes: { hidden: '' }, children: [el('SPAN'), el('STRONG'), el('h1'), el('rect'), el('button')] }),
            el('p', { style: { margin: '4px', '--fill': 'red', '--stroke-width': '2px' } }),
          ]),
          pseudoElements: pBefore,
        }],
      },
    },
    {
      id: 'no_table_props_custom_props_similar_names_and_media',
      earlyOut: true,
      rawSteps: [{
        rules: [
          { selector: '.a', declarations: { '--fill': 'red', '--stroke': 'blue', '--opacity': '0.5', margin: '2px' } },
          { selector: '.b', declarations: { 'fill-custom': 'x', 'my-fill': 'red', 'color-scheme': 'dark', 'font-size-adjust': '0.5', 'display-mode': 'x', backgroundColor: 'linear-gradient(red, blue)' } },
          { selector: '.never-match', declarations: { paddingTop: '3px' }, media: { minWidth: 2000 } },
          { selector: '.c::before', declarations: { content: '"ok"', backgroundColor: '#123456' } },
        ],
        root: doc([
          el('DIV', {
            className: 'a c',
            pseudoElements: ['::before'],
            style: 'margin: 5px; MARGIN-TOP: 6px !important; --fill: green',
            children: [el('SPAN', { className: 'b', textContent: 'fill:red' })],
          }),
        ]),
        treeOptions: { pseudoElements: pBoth },
      }],
      facade: {
        rules: [
          { selector: '.a', declarations: { '--fill': 'red', '--stroke': 'blue', '--opacity': '0.5', margin: '2px' } },
          { selector: '.b', declarations: { 'fill-custom': 'x', 'my-fill': 'red', 'color-scheme': 'dark', 'font-size-adjust': '0.5', 'display-mode': 'x', backgroundColor: 'linear-gradient(red, blue)' } },
          { selector: '.never-match', declarations: { paddingTop: '3px' }, media: { minWidth: 2000 } },
          { selector: '.c::before', declarations: { content: '"ok"', backgroundColor: '#123456' } },
        ],
        pseudoElements: pBoth,
        passes: [{
          root: doc([
            el('DIV', {
              className: 'a c',
              style: 'margin: 5px; MARGIN-TOP: 6px !important; --fill: green',
              children: [el('SPAN', { className: 'b', textContent: 'fill:red' })],
            }),
          ]),
          pseudoElements: pBoth,
        }],
      },
    },
    {
      id: 'no_table_props_mixed_partial_rules_and_inline_margin',
      earlyOut: true,
      rawSteps: [{
        rules: [
          { selector: '.match', declarations: { backgroundColor: 'red', padding: '10px' } },
          { selector: '.no-match', declarations: { backgroundColor: 'blue', width: '10px' } },
          { selector: 'div > span', declarations: { backgroundColor: 'green', borderRadius: '2px' }, media: { minWidth: 10 } },
        ],
        root: doc([
          el('DIV', {
            className: 'match',
            children: [
              el('SPAN', { style: 'margin: 1px' }),
              el('SPAN', { style: { paddingLeft: '4px', borderColor: '#ff00ff' } }),
              el('P', { className: 'other', style: 'MARGIN: 2px !important' }),
            ],
          }),
        ]),
      }],
      facade: {
        rules: [
          { selector: '.match', declarations: { backgroundColor: 'red', padding: '10px' } },
          { selector: '.no-match', declarations: { backgroundColor: 'blue', width: '10px' } },
          { selector: 'div > span', declarations: { backgroundColor: 'green', borderRadius: '2px' }, media: { minWidth: 10 } },
        ],
        passes: [{
          root: doc([
            el('DIV', {
              className: 'match',
              children: [
                el('SPAN', { style: 'margin: 1px' }),
                el('SPAN', { style: { paddingLeft: '4px', borderColor: '#ff00ff' } }),
                el('P', { className: 'other', style: 'MARGIN: 2px !important' }),
              ],
            }),
          ]),
        }],
      },
    },
    {
      id: 'non_early_out_merged_basehide_display_rule',
      earlyOut: false,
      includeBaseHide: true,
      rawSteps: [{ rules: NINE_NO_TABLE_PROP_RULES, root: s1NoTablePropTree(20), treeOptions: { pseudoElements: pBefore } }],
      facade: {
        rules: NINE_NO_TABLE_PROP_RULES,
        includeBaseHideRules: true,
        pseudoElements: pBefore,
        passes: [{ root: s1NoTablePropTree(20), pseudoElements: pBefore }],
      },
    },
    {
      id: 'non_early_out_svg_fill_stroke_rules_and_inheritance',
      earlyOut: false,
      rawSteps: [{
        rules: [
          { selector: '.shape', declarations: { fill: '#ff0000', stroke: 'url(#grad) blue', strokeWidth: '2px', fillRule: 'evenodd' } },
          { selector: 'g.box', declarations: { stroke: '#00ff00', fillOpacity: '0.5' } },
        ],
        root: doc([
          el('svg', {
            children: [el('g', {
              className: 'box',
              children: [el('rect', { className: 'shape', children: [el('circle', {})] })],
            })],
          }),
        ]),
      }],
      facade: {
        rules: [
          { selector: '.shape', declarations: { fill: '#ff0000', stroke: 'url(#grad) blue', strokeWidth: '2px', fillRule: 'evenodd' } },
          { selector: 'g.box', declarations: { stroke: '#00ff00', fillOpacity: '0.5' } },
        ],
        passes: [{
          root: doc([
            el('svg', {
              children: [el('g', {
                className: 'box',
                children: [el('rect', { className: 'shape', children: [el('circle', {})] })],
              })],
            }),
          ]),
        }],
      },
    },
    {
      id: 'non_early_out_s1_color_font_overflow_opacity_inline',
      earlyOut: false,
      rawSteps: [{ rules: REAL_S1_STYLE_RULES, root: realS1LikeTree(1500), treeOptions: { pseudoElements: pBefore } }],
      facade: {
        rules: REAL_S1_STYLE_RULES,
        pseudoElements: pBefore,
        passes: [{ root: realS1LikeTree(1500), pseudoElements: pBefore }],
      },
    },
    {
      id: 'non_early_out_rules_absent_but_inline_fill_red',
      earlyOut: false,
      rawSteps: [{
        rules: [],
        root: doc([
          el('svg', { children: [
            el('rect', { style: 'fill:red' }),
            el('rect', { style: 'stroke:#00ff00;fill-opacity:0.25' }),
          ] }),
        ]),
      }],
      facade: {
        rules: [],
        passes: [{
          root: doc([
            el('svg', { children: [
              el('rect', { style: 'fill:red' }),
              el('rect', { style: 'stroke:#00ff00;fill-opacity:0.25' }),
            ] }),
          ]),
        }],
      },
    },
    {
      id: 'non_early_out_inline_uppercase_no_space_important_variants',
      earlyOut: false,
      rawSteps: [{
        rules: [{ selector: '.x', declarations: { backgroundColor: 'black', margin: '1px' } }],
        root: doc([
          el('g', { children: [
            el('rect', { className: 'x', style: 'FILL:red' }),
            el('rect', { className: 'x', style: 'stroke:blue !important;fill-opacity:0.5' }),
            el('rect', { className: 'x', style: ' fill : green ; stroke-width:3px ' }),
            el('rect', { className: 'x', style: { fontSize: '20px', opacity: '0.4' } }),
            el('rect', { className: 'x', style: { cssText: 'color:rebeccapurple !important' } }),
            el('div', { className: 'x', style: 'display:none; overflow:hidden; font-family:monospace' }),
          ] }),
        ]),
      }],
      facade: {
        rules: [{ selector: '.x', declarations: { backgroundColor: 'black', margin: '1px' } }],
        passes: [{
          root: doc([
            el('g', { children: [
              el('rect', { className: 'x', style: 'FILL:red' }),
              el('rect', { className: 'x', style: 'stroke:blue !important;fill-opacity:0.5' }),
              el('rect', { className: 'x', style: ' fill : green ; stroke-width:3px ' }),
              el('rect', { className: 'x', style: { fontSize: '20px', opacity: '0.4' } }),
              el('rect', { className: 'x', style: { cssText: 'color:rebeccapurple !important' } }),
              el('div', { className: 'x', style: 'display:none; overflow:hidden; font-family:monospace' }),
            ] }),
          ]),
        }],
      },
    },
    {
      id: 'non_early_out_custom_prop_var_into_svg_fill',
      earlyOut: false,
      rawSteps: [{
        rules: [
          { selector: '.a', declarations: { '--paint': '#ff0000', fill: 'var(--paint)' } },
          { selector: '.b', declarations: { fill: 'var(--brand, blue)' } },
          { selector: '.c', declarations: { '--paint': 'green', fill: 'var(--paint)' } },
        ],
        root: doc([
          el('svg', { children: [
            el('rect', { className: 'a c' }),
            el('rect', { className: 'b', style: { '--brand': 'orange' } }),
          ] }),
        ]),
      }],
      facade: {
        rules: [
          { selector: '.a', declarations: { '--paint': '#ff0000', fill: 'var(--paint)' } },
          { selector: '.b', declarations: { fill: 'var(--brand, blue)' } },
          { selector: '.c', declarations: { '--paint': 'green', fill: 'var(--paint)' } },
        ],
        passes: [{
          root: doc([
            el('svg', { children: [
              el('rect', { className: 'a c' }),
              el('rect', { className: 'b', style: { '--brand': 'orange' } }),
            ] }),
          ]),
        }],
      },
    },
    {
      id: 'non_early_out_unmatched_svg_rule_still_conservative',
      earlyOut: false,
      rawSteps: [{
        rules: [
          { selector: '.does-not-exist', declarations: { fill: 'red', stroke: 'blue' } },
          { selector: '.other', declarations: { margin: '1px', backgroundColor: '#abcdef' } },
          { selector: '.never::after', declarations: { color: 'purple' } },
        ],
        root: doc([
          el('DIV', { className: 'other', pseudoElements: ['::before'], children: [el('SPAN', { className: 'plain' })] }),
        ]),
        treeOptions: { pseudoElements: ['::before'] },
      }],
      facade: {
        rules: [
          { selector: '.does-not-exist', declarations: { fill: 'red', stroke: 'blue' } },
          { selector: '.other', declarations: { margin: '1px', backgroundColor: '#abcdef' } },
          { selector: '.never::after', declarations: { color: 'purple' } },
        ],
        pseudoElements: ['::before'],
        passes: [{
          root: doc([
            el('DIV', { className: 'other', children: [el('SPAN', { className: 'plain' })] }),
          ]),
          pseudoElements: ['::before'],
        }],
      },
    },
    {
      id: 'non_early_out_camelcase_vendor_upper_rule_props_and_pseudo',
      earlyOut: false,
      rawSteps: [{
        rules: [
          { selector: '.a', declarations: { fillOpacity: '0.4' } },
          { selector: '.b', declarations: { '-webkit-stroke': 'red' } },
          { selector: '.c', declarations: { FILL: 'blue', StrokeWidth: '3px', color: 'green' } },
          { selector: '.d', declarations: { display: 'block', opacity: '0.9', fontFamily: 'sans-serif' } },
          { selector: '.x::before', declarations: { fill: 'orange', stroke: '#00ff00' } },
        ],
        root: doc([
          el('g', { children: [
            el('rect', { className: 'a' }),
            el('rect', { className: 'b' }),
            el('rect', { className: 'c' }),
            el('rect', { className: 'd' }),
            el('g', { className: 'x' }),
          ] }),
        ]),
        treeOptions: { pseudoElements: pBefore },
      }],
      facade: {
        rules: [
          { selector: '.a', declarations: { fillOpacity: '0.4' } },
          { selector: '.b', declarations: { '-webkit-stroke': 'red' } },
          { selector: '.c', declarations: { FILL: 'blue', StrokeWidth: '3px', color: 'green' } },
          { selector: '.d', declarations: { display: 'block', opacity: '0.9', fontFamily: 'sans-serif' } },
          { selector: '.x::before', declarations: { fill: 'orange', stroke: '#00ff00' } },
        ],
        pseudoElements: pBefore,
        passes: [{
          root: doc([
            el('g', { children: [
              el('rect', { className: 'a' }),
              el('rect', { className: 'b' }),
              el('rect', { className: 'c' }),
              el('rect', { className: 'd' }),
              el('g', { className: 'x' }),
            ] }),
          ]),
          pseudoElements: pBefore,
        }],
      },
    },
  ];
}

// Captured from baseline wasm 9e589326b46616cceb97f8ca5965042cd83fbf10a633d3ca6faf6c54e95553c4.
const BASELINE = {
  "no_table_props_s1_like_9rules_multi_node": {
    "raw": [
      {
        "nodeCount": 9003,
        "styles": {
          "byteLength": 4609536,
          "sha256": "22aae0d589797bdc80daf78d92b02542c0c1e5a0fc3d274a945fcb18a011f3dd"
        },
        "errors": {
          "byteLength": 36012,
          "sha256": "442055ae8287c3c08486a7a365647bbfca61c60b8758a80e1a4aa653c8bd5ee0"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 180112,
          "sha256": "aed5d856fddaead32edb44181ccfd33e3d0b095ddd01cfb0aa3f44fa93e9ffad"
        },
        "sct1": {
          "byteLength": 144088,
          "sha256": "38124457d6d3756e797150ee90b0bf3c7920cdb0551603211c4a78eca4848628"
        },
        "scx1": {
          "byteLength": 1728600,
          "sha256": "0d0e1f37d8e7a4d79d57959fd6eae8d29255004f1bc2a032b38d26f1f61f2611"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "2ca2a905aa88e640855cd7fdb318a5aac5f577d50a4565a999d7beb866a2592d"
    ]
  },
  "no_table_props_empty_rules_ua_defaults_hidden_inputs": {
    "raw": [
      {
        "nodeCount": 15,
        "styles": {
          "byteLength": 7680,
          "sha256": "002628ccbdc474ecdf4d5fefdc768dc8efb318123866ae7c0ef7ddf979bf9826"
        },
        "errors": {
          "byteLength": 60,
          "sha256": "5dcc1b5872dd9ff1c234501f1fefda01f664164e1583c3e1bb3dbea47588ab31"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 352,
          "sha256": "d35a969962c544767e6305fc6d30b0b8efb9b600cb3f3fd38787542d4c32da57"
        },
        "sct1": {
          "byteLength": 264,
          "sha256": "181cbcf6fa62f1e06e06b99b2ff883649396f902834c374b8e2a3bc33b8a4f22"
        },
        "scx1": {
          "byteLength": 2904,
          "sha256": "1d5751d7e79c313881cd84e60952a4edc6b7c5bf77477106c7954c36ffa049c3"
        },
        "scr1": {
          "byteLength": 102,
          "sha256": "4d50bd1992cb88efa2896c76582f89371a4953a465de3fdbd3032fb8a41da3cf"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "4f4dd2050b4dba6ea37467b92ff582241fbf5185fc4d8122995f7e1a4814f59c"
    ]
  },
  "no_table_props_custom_props_similar_names_and_media": {
    "raw": [
      {
        "nodeCount": 6,
        "styles": {
          "byteLength": 3072,
          "sha256": "e2077624907be347379a81b124fb5d42e75107a2530e750a00a48aeb969b5d79"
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
          "byteLength": 172,
          "sha256": "ee2ebcbc9809e683893f64addfd572994f249c1217e63017776aa625045401aa"
        },
        "sct1": {
          "byteLength": 134,
          "sha256": "d958fe4486d9f48526b30a737ffc5be2fabc5099e20f66c01d410be32a0a8573"
        },
        "scx1": {
          "byteLength": 1176,
          "sha256": "47f4bc224fc6ba9a4fcaf136c9d75f26c2bf8063307398cb197fb26046b720c8"
        },
        "scr1": {
          "byteLength": 259,
          "sha256": "3d70cc6fed117994cfb1613c24433a57e43595b9052b1d6c48807480976bd2ef"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "e1a851291ea42fea99e95a5fd62a83b20f4e107721af7c169a8fb0cd059e9f36"
    ]
  },
  "no_table_props_mixed_partial_rules_and_inline_margin": {
    "raw": [
      {
        "nodeCount": 5,
        "styles": {
          "byteLength": 2560,
          "sha256": "0e9fd2745c6efba5a7c949b98518ab366090669fd615c92b8312a910978f704c"
        },
        "errors": {
          "byteLength": 20,
          "sha256": "de47c9b27eb8d300dbb5f2c353e632c393262cf06340c4fa7f1b40c4cbd36f90"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 152,
          "sha256": "d5b14449e0f47b3d9e83d23c346ac402012321602f774b501a107bab3dc2b3cf"
        },
        "sct1": {
          "byteLength": 104,
          "sha256": "7f9148f6ce3c58548042cddb3682eab99cab08b4562916d4e90ab0201ede0115"
        },
        "scx1": {
          "byteLength": 984,
          "sha256": "496e3e28a1e9ac9cc9c44de35142baf9b234ed4c666df794d879c88ce9748603"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "86dad7ed1a15716361346fa4d1e735b1a020adea3cd422520bc2f27bc85751df"
    ]
  },
  "non_early_out_merged_basehide_display_rule": {
    "raw": [
      {
        "nodeCount": 123,
        "styles": {
          "byteLength": 62976,
          "sha256": "c10d7ffbfad2f939751b460ed6324721a02f659441ea5536141317bf1b3c7286"
        },
        "errors": {
          "byteLength": 492,
          "sha256": "aaf4a48db8af6b0cb05bff1b3b4847cb6235f0de26ccc6c56aa184032dba0063"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 2512,
          "sha256": "1051032bd01c12c900e249dc38055826b69adfc404744d6338c893b6eb022705"
        },
        "sct1": {
          "byteLength": 2008,
          "sha256": "79c6c49101d77c1b4b056cc700c3f7bdec36cc935c479044e430765a249912fc"
        },
        "scx1": {
          "byteLength": 23640,
          "sha256": "84d35333f69351803036b1edc78508660f60b16683174903e345b71dc5e99fe8"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "7a7257c70c7faca28c5e124bc858d61750be37709e90a3bcbf00855fc0389508"
    ]
  },
  "non_early_out_svg_fill_stroke_rules_and_inheritance": {
    "raw": [
      {
        "nodeCount": 5,
        "styles": {
          "byteLength": 2560,
          "sha256": "2ecef17ce8d7037f29b2ff8016886b8f42a8084a92da61fe3eb708d01f24bb38"
        },
        "errors": {
          "byteLength": 20,
          "sha256": "de47c9b27eb8d300dbb5f2c353e632c393262cf06340c4fa7f1b40c4cbd36f90"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 404,
          "sha256": "0175c3a57400d52caf25f632f00b1fa5a54b1b13d6033a2eda7efc7500f1a716"
        },
        "sct1": {
          "byteLength": 104,
          "sha256": "7f9148f6ce3c58548042cddb3682eab99cab08b4562916d4e90ab0201ede0115"
        },
        "scx1": {
          "byteLength": 984,
          "sha256": "00bc7ed425aef4e77618ae60089388d992f3a0b8b2bcffb56e79a170c87f5683"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 3
      }
    ],
    "facade": [
      "903795439968c7b76868374ee6d6bddeca16a65d28907a5e5fe8078a4f8e9bf7"
    ]
  },
  "non_early_out_s1_color_font_overflow_opacity_inline": {
    "raw": [
      {
        "nodeCount": 9011,
        "styles": {
          "byteLength": 4613632,
          "sha256": "64756576df5011bb7894343de2c409ebcf38a5b03a1a7b088b675d8cacb6ebbf"
        },
        "errors": {
          "byteLength": 36044,
          "sha256": "ab2dfe7b6b933bffee7ddf001828dddbaafdc1997f43c4aefa756529bd3a86dc"
        },
        "side_bytes": {
          "byteLength": 544,
          "sha256": "e0297e6fb06cbfae91b95ca0b79a4399a17b4337409fa23f8d7218eb0a156cde"
        },
        "sgp1": {
          "byteLength": 594676,
          "sha256": "0f7b6e971d9f4e323ffa7839d6cb169eb3c6bac1b316a699d548f06f848f906d"
        },
        "sct1": {
          "byteLength": 144216,
          "sha256": "ef6a23b2d0e06d77b72b10605117b899bad1a91ff72cd5da406cc1b6e8a151d8"
        },
        "scx1": {
          "byteLength": 1730136,
          "sha256": "8ad1f5c9755b3eeb4a72aed7e251e9017405c75f77c878ce4570c77b213835f1"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 9008
      }
    ],
    "facade": [
      "3a1059a72ac4851bf1f4f5aba22dd08feb0ef7a78ce90f46d2bc7358bbc4b857"
    ]
  },
  "non_early_out_rules_absent_but_inline_fill_red": {
    "raw": [
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "5df10352f4c0c31ab0620295a199a963d32684e82c593cfb07d45faca7a83a9b"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 200,
          "sha256": "98915f1c0b9d491de250b9267c250dee3dda58288c69549f1380af456b7e2848"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "aa840469b0db1f633f01f6ff812492682f18bb3a6e5ae3212906d0ad1515c324"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 2
      }
    ],
    "facade": [
      "cbbb4412f10a862cf76e244493792f5bfcb8a7bef1b6d17e885fc8b896d9356d"
    ]
  },
  "non_early_out_inline_uppercase_no_space_important_variants": {
    "raw": [
      {
        "nodeCount": 8,
        "styles": {
          "byteLength": 4096,
          "sha256": "74b454b4647c5639024c8637953205f16d2492979a66209a5bd8076fb05568a7"
        },
        "errors": {
          "byteLength": 32,
          "sha256": "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
        },
        "side_bytes": {
          "byteLength": 456,
          "sha256": "8a561a01ca4648c585f4bc5fc01603f36ae1c88e2f92923448b03fdfdcc4a432"
        },
        "sgp1": {
          "byteLength": 436,
          "sha256": "dd989d7f7a2021a6bbdb6f213f035c738062c9114cc4743110c28f29ca112fe9"
        },
        "sct1": {
          "byteLength": 152,
          "sha256": "1e362d00cfe76746ce9840b5fbf1e5d696f5d5b0d5cfdd7392fd8f7d16b92add"
        },
        "scx1": {
          "byteLength": 1560,
          "sha256": "b5138fa1a4a091576c0999cb7cc19b1e9a9451e815173ccaa05b6c3a5dc6b6a7"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 6
      }
    ],
    "facade": [
      "8453ae39ec1ad932844473ad1bd6e988ef0f52ded48078d100c106fddaca19c2"
    ]
  },
  "non_early_out_custom_prop_var_into_svg_fill": {
    "raw": [
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "5df10352f4c0c31ab0620295a199a963d32684e82c593cfb07d45faca7a83a9b"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 188,
          "sha256": "cec9d9e9e76f4ed140a231501727ed48157aee04948a18123fe4624ea8e0b22b"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "aa840469b0db1f633f01f6ff812492682f18bb3a6e5ae3212906d0ad1515c324"
        },
        "scr1": {
          "byteLength": 101,
          "sha256": "1b13630bca65284b13cb28e496533eb74f86c07c7d161425cd215394fc9562bc"
        },
        "sgp1NonEmptyRows": 2
      }
    ],
    "facade": [
      "e6bf55f393209284c300b8ec62bc4fcec3a13ad3a4f919f20d64559f2adea49a"
    ]
  },
  "non_early_out_unmatched_svg_rule_still_conservative": {
    "raw": [
      {
        "nodeCount": 5,
        "styles": {
          "byteLength": 2560,
          "sha256": "ee699241f4282cf3eec799cecdf770a9a3bbf948cf194d57aade79a892b28631"
        },
        "errors": {
          "byteLength": 20,
          "sha256": "de47c9b27eb8d300dbb5f2c353e632c393262cf06340c4fa7f1b40c4cbd36f90"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 152,
          "sha256": "d5b14449e0f47b3d9e83d23c346ac402012321602f774b501a107bab3dc2b3cf"
        },
        "sct1": {
          "byteLength": 104,
          "sha256": "7f9148f6ce3c58548042cddb3682eab99cab08b4562916d4e90ab0201ede0115"
        },
        "scx1": {
          "byteLength": 984,
          "sha256": "5d5230432e13118fc4e093bbe066ef92757f391127c6f4a404ed87e583902825"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "546516456075cf4cb89bb91f485e2bdb3540b172bdb1a506b737d1b47e7fdc02"
    ]
  },
  "non_early_out_camelcase_vendor_upper_rule_props_and_pseudo": {
    "raw": [
      {
        "nodeCount": 13,
        "styles": {
          "byteLength": 6656,
          "sha256": "9a4952db1028c015ea3bd50f7b1b5094292bac44816173da7a2f9a4586737fb5"
        },
        "errors": {
          "byteLength": 52,
          "sha256": "7955cb2de90dd9efc6df9fdbf5f5d10c114f4135a9a6b52db1003be749e32f7a"
        },
        "side_bytes": {
          "byteLength": 456,
          "sha256": "77f3fa0ffc536fc0f8719768bd11855d50ee52bd117f6d32f76ecb7148ca28d8"
        },
        "sgp1": {
          "byteLength": 656,
          "sha256": "a2a4e84799dcedf7a7520d1b8714cc0f3a845cc3db931312272aa3b15d8be351"
        },
        "sct1": {
          "byteLength": 232,
          "sha256": "4e8415d81076ac1d554e3371045284bd575ab7231bfad4b3c4015d62a1231d67"
        },
        "scx1": {
          "byteLength": 2520,
          "sha256": "60f3e72f635384d6d1a87df14f21b2963df2c0f442ce8311e4bb4f44ad175ecc"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 9
      }
    ],
    "facade": [
      "ec756985e18e5df635c4f1210bc8455a919467f435a4f1c636224fe072482f8c"
    ]
  },
  "session_reuse_alternating": {
    "raw": [
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "3a7a8de0fd3f491f10d28973e75036dcbe7890a47213d496562a3cd56e33f35d"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 132,
          "sha256": "b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "f5a38b0c711d0d20aa76b2b527f8fa1adcbcffa3115a849bfe5e92ce4c48a90f"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "b22a2879b4a4a0c8dfdd62164561f96820e6759dca8efe4a47f08d42cdb3ffed"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 160,
          "sha256": "9b05ccd5b6db01924ed7ab646b3d2a88c20e9d267bfa2feb9e330b51e536488c"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "8b1ab6b38c596f306d4972079261ded783f4e2c4c09b005ee7fc5abea8bcf3a8"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 1
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "3a7a8de0fd3f491f10d28973e75036dcbe7890a47213d496562a3cd56e33f35d"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 132,
          "sha256": "b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "f5a38b0c711d0d20aa76b2b527f8fa1adcbcffa3115a849bfe5e92ce4c48a90f"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "b22a2879b4a4a0c8dfdd62164561f96820e6759dca8efe4a47f08d42cdb3ffed"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 160,
          "sha256": "037cc5c909ebcbeb21dbf53ba0bdd40f36523fde3eb9e8cf62ad3eda29fde3c1"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "8b1ab6b38c596f306d4972079261ded783f4e2c4c09b005ee7fc5abea8bcf3a8"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 1
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "6b4a327580be70ebf319a17ed972b02198c5b9687e66e269957cfcda748e13e3"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 160,
          "sha256": "533f8fd846c9d1de882f199014115d48d478b48734b8ef7eb3fcc78b83ff25ca"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "e6a2b32e108927cf74405f11f8ab9d19d05335c0addcf9b5617b25261bfe8f8a"
        },
        "scr1": {
          "byteLength": 58,
          "sha256": "3aa2ae65861727861309cf3fbf9f54e598ae0d63d281b3ebd3679fa431879127"
        },
        "sgp1NonEmptyRows": 1
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "9c86dadee92f34d7a99a3b6b313f834f51532678ecaa624a0292416d30a71f79"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 300,
          "sha256": "c9b4803623b05ddcd98dc235f0cb8da4035060142b9da25814b79687211a1565"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "c88a38156283e2dace5190833132ff14ead71e2825538006d279d2402b1a40c7"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 3
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "b22a2879b4a4a0c8dfdd62164561f96820e6759dca8efe4a47f08d42cdb3ffed"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 160,
          "sha256": "9b05ccd5b6db01924ed7ab646b3d2a88c20e9d267bfa2feb9e330b51e536488c"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "8b1ab6b38c596f306d4972079261ded783f4e2c4c09b005ee7fc5abea8bcf3a8"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 1
      },
      {
        "nodeCount": 4,
        "styles": {
          "byteLength": 2048,
          "sha256": "3a7a8de0fd3f491f10d28973e75036dcbe7890a47213d496562a3cd56e33f35d"
        },
        "errors": {
          "byteLength": 16,
          "sha256": "374708fff7719dd5979ec875d56cd2286f6d3cf7ec317a3b25632aab28ec37bb"
        },
        "side_bytes": {
          "byteLength": 352,
          "sha256": "16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d"
        },
        "sgp1": {
          "byteLength": 132,
          "sha256": "b21300db62f45f09764016b9c35119b1eb778257be0c09540a56c075305aeb5d"
        },
        "sct1": {
          "byteLength": 88,
          "sha256": "cef9da15c4920ec06dfc2024346a8644e21e3ecc3f936433c0cb810950ddcaf1"
        },
        "scx1": {
          "byteLength": 792,
          "sha256": "f5a38b0c711d0d20aa76b2b527f8fa1adcbcffa3115a849bfe5e92ce4c48a90f"
        },
        "scr1": {
          "byteLength": 20,
          "sha256": "f566de769eb0203714bd20d9a501472f850bf19885c3c725f23d15b18199f857"
        },
        "sgp1NonEmptyRows": 0
      }
    ],
    "facade": [
      "3cd20da62ef17c20fe959c728cc3515ce46d6587a9c5f9f9c798dbf7e859c3d1",
      "927950816a345d4751516b305affabbb9f9ae6f16ff7b7a9f82b219206b57b06",
      "3cd20da62ef17c20fe959c728cc3515ce46d6587a9c5f9f9c798dbf7e859c3d1",
      "927950816a345d4751516b305affabbb9f9ae6f16ff7b7a9f82b219206b57b06",
      "3cd20da62ef17c20fe959c728cc3515ce46d6587a9c5f9f9c798dbf7e859c3d1",
      "5ab6c07f0bfa91e0ffb207d0815fc5d34ad445207033f94daf164287de520bff"
    ]
  }
};

test('M887 SVG paint property table constant has 50 entries including color/display/opacity/font-size', () => {
  assert.equal(EXPECTED_SVG_PAINT_PROP_NAMES.length, 50);
  for (const name of ['fill', 'stroke', 'color', 'display', 'opacity', 'font-size', 'font-family', 'overflow', 'visibility']) {
    assert.ok(EXPECTED_SVG_PAINT_PROP_NAMES.includes(name), `${name} must be in SVG_PAINT_PROP_NAMES`);
  }
  assert.ok(!EXPECTED_SVG_PAINT_PROP_NAMES.includes('--fill'), 'custom props are separate from --fill property names');
  assert.equal(typeof BASELINE_WASM_SHA256_FOR_PROVENANCE, 'string');
});

test('M887 early-out and conservative non-early-out SGP1 + full style raw segments match baseline sha256', () => {
  const cases = buildCases();
  assert.ok(cases.length >= 12, 'fixture coverage');
  for (const c of cases) {
    const expected = BASELINE[c.id];
    assert.ok(expected, `missing baseline pin for ${c.id}`);
    const actual = runRawPasses(c.rawSteps, { includeBaseHide: c.includeBaseHide });
    assert.equal(actual.length, expected.raw.length, `${c.id} pass count`);
    for (let p = 0; p < actual.length; p += 1) {
      const exp = expected.raw[p];
      const got = actual[p];
      assert.equal(got.nodeCount, exp.nodeCount, `${c.id} pass ${p} nodeCount`);
      assert.equal(got.sgp1NonEmptyRows, exp.sgp1NonEmptyRows, `${c.id} pass ${p} non-empty SGP1 rows`);
      if (c.earlyOut) {
        assert.equal(got.sgp1NonEmptyRows, 0, `${c.id} early-out path must emit zero non-empty SGP1 rows`);
        const nodeCount = got.nodeCount;
        assert.equal(got.sgp1.byteLength, (13 + 5 * nodeCount) * 4, `${c.id} minimal SGP1 byte length`);
      } else if (c.id.startsWith('non_early_out_svg_fill') || c.id.includes('inline_')) {
        assert.ok(got.sgp1NonEmptyRows > 0, `${c.id} must have non-empty SGP1 rows`);
      }
      for (const seg of ['sgp1', 'styles', 'errors', 'side_bytes', 'sct1', 'scx1', 'scr1']) {
        assert.equal(got[seg].byteLength, exp[seg].byteLength, `${c.id} pass ${p} ${seg} byteLength`);
        assert.equal(got[seg].sha256, exp[seg].sha256, `${c.id} pass ${p} ${seg} sha256`);
      }
    }
  }
});

test('M887 full createStyleKernelResolver resolveTree outputs match baseline sha256 (stylesV2/sideTablesV2/SGP1 entries/pseudo)', () => {
  const cases = buildCases();
  for (const c of cases) {
    const expected = BASELINE[c.id];
    assert.ok(expected, `missing baseline pin for ${c.id}`);
    const { rules, includeBaseHideRules, pseudoElements, passes } = c.facade;
    const effectiveBaseHide = includeBaseHideRules !== undefined ? includeBaseHideRules : (c.earlyOut ? false : undefined);
    const hashes = runFacadePasses(passes, { rules, includeBaseHideRules: effectiveBaseHide, pseudoElements });
    assert.deepEqual(hashes, expected.facade, `${c.id} facade output hashes`);
  }
});

test('M887 session reuse across alternating early-out and full-path resolves never leaks stale SGP1 or rules', () => {
  const rulesNoSvg = [{ selector: '.box', declarations: { margin: '4px', backgroundColor: '#112233' } }];
  const rulesSvg = [{ selector: '.box', declarations: { fill: 'red', stroke: 'blue' } }];
  const r1 = doc([el('div', { className: 'box', children: [el('span', { style: 'margin: 1px' }), el('span', {})] })]);
  const r2 = doc([el('div', { className: 'box', children: [el('span', { style: 'fill:red' }), el('span', {})] })]);
  const r3 = doc([el('div', { className: 'box', children: [el('span', { style: 'FILL:red !important' }), el('span', {})] })]);
  const r4 = doc([el('div', { className: 'box', children: [el('span', { style: 'margin: 9px; --fill: blue' }), el('span', { style: { stroke: 'green' } })] })]);

  const steps = [
    { rules: rulesNoSvg, root: r1 },
    { root: r2 },
    { rules: rulesNoSvg, root: r1 },
    { root: r3 },
    { root: r4 },
    { rules: rulesSvg, root: r1 },
    { rules: rulesNoSvg, root: r2 },
    { rules: rulesNoSvg, root: r1 },
  ];
  const expected = BASELINE.session_reuse_alternating.raw;
  const actual = runRawPasses(steps);
  assert.deepEqual(actual.map((s) => s.sgp1.sha256), expected.map((s) => s.sgp1.sha256), 'alternating SGP1 sha sequence');
  assert.deepEqual(actual, expected, 'alternating raw segments equal baseline sequence');

  // One facade session alternating early-out (r1/r4-without-stroke) and full
  // (inline fill/stroke) passes with fixed rules: no stale SGP1 on either side.
  const facadeSteps = [r1, r2, r1, r3, r1, r4];
  const facadeHashes = runFacadePasses(
    facadeSteps.map((root) => ({ root })),
    { rules: rulesNoSvg, includeBaseHideRules: false },
  );
  assert.deepEqual(facadeHashes, BASELINE.session_reuse_alternating.facade, 'alternating facade hashes');
});

test('M887 40-round differential mutation against fresh full-path resolver (SGP1 + side tables + rows)', () => {
  const rules = [
    { selector: '.card', declarations: { backgroundColor: '#223344', margin: '3px', borderColor: '#112233' } },
    { selector: '.accent', declarations: { borderColor: '#aabbcc', paddingTop: '4px' } },
    { selector: '.never', declarations: { marginLeft: '9px' } },
  ];
  const seedRulesSvg = [
    { selector: '.card', declarations: { margin: '3px' } },
    { selector: '.fillme', declarations: { fill: '#ff00aa', strokeWidth: '2px' } },
  ];
  let s = 0x9e3779b9;
  const rand = (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 8) % n;
  };
  const inlinePool = [
    '',
    'margin: 4px',
    '--fill: red',
    'fill:red',
    'FILL:blue',
    'stroke: #00ff00 !important',
    'opacity: 0.5',
    'fontSize: 18px',
    'color: purple',
    'fill-opacity: 0.3',
    'margin: 1px; --stroke: red',
  ];

  function makeRandomTree(round, rootRef) {
    const count = 3 + rand(8);
    const kids = [];
    for (let i = 0; i < count; i += 1) {
      kids.push({
        tagName: i % 4 === 0 ? 'rect' : i % 4 === 1 ? 'g' : 'div',
        nodeType: 1,
        className: rand(3) === 0 ? 'card' : rand(2) === 0 ? 'card accent' : 'other',
        style: inlinePool[rand(inlinePool.length)],
        textContent: rand(2) === 0 ? 'txt' : '',
        childNodes: i % 3 === 0 ? [{ tagName: 'rect', nodeType: 1, className: 'fillme', style: inlinePool[rand(inlinePool.length)], childNodes: [] }] : [],
      });
    }
    const tree = { tagName: '#DOCUMENT', nodeType: 9, childNodes: [rootRef || { tagName: 'div', nodeType: 1, id: 'root', style: inlinePool[rand(inlinePool.length)], childNodes: kids }] };
    linkParents(tree);
    return tree;
  }

  const runRandomSuite = (rulesForSession) => {
    const live = createStyleKernelResolver({
      core: freshCore(),
      precompiledRules: encodeKernelRules(rulesForSession),
      includeBaseHideRules: false,
    });
    const distinct = new Set();
    try {
      for (let r = 0; r < 40; r += 1) {
        const tree = makeRandomTree(r);
        const vp = { width: 900 + (r % 5) * 40, height: 700 + (r % 3) * 20 };
        const out = live.resolveTree(tree, { viewport: vp });
        const hLive = hashFacadeSnapshot(live, tree, out, undefined);

        const oracle = createStyleKernelResolver({
          core: freshCore(),
          precompiledRules: encodeKernelRules(rulesForSession),
          includeBaseHideRules: false,
        });
        try {
          const outOracle = oracle.resolveTree(tree, { viewport: vp });
          const hOracle = hashFacadeSnapshot(oracle, tree, outOracle, undefined);
          assert.equal(hLive, hOracle, `round ${r} full style + SGP1 output sha256 mismatch`);
          distinct.add(hLive);
        } finally {
          oracle.dispose();
        }
      }
    } finally {
      live.dispose();
    }
    assert.ok(distinct.size > 5, 'random mutations exercise distinct style states');
  };

  runRandomSuite(rules);
  runRandomSuite(seedRulesSvg);
});
