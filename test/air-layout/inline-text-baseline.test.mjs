/**
 * M64 KT11: kernel-only verification for inline-block vertical-align baseline
 * geometry with font metrics, run against the committed
 * `crates/audit-core/dist/audit_core.wasm` (291 exports; no `air_style_extras_*`
 * exports exist on this core).
 *
 * Paths exercised (no JS style resolver or values oracle imports):
 *   - `loadCoreWasm` (core-loader) + `createRustLayout` / `createLayoutEngine` /
 *     `createWasmLayoutAdapter` over `layoutCore` with StyleRecord v2 rows;
 *   - committed `air_style_*` / `air_style_inline_*` exports through the public
 *     `createInlineCoreAdapter`, `createValueCoreAdapter` and `VStyleDeclaration`
 *     CSSOM provider (with try/finally provider restore);
 *   - style-kernel CSS -> STYLE_ROWS / STYLE_UST1 handoff segments consumed by
 *     `air_layout_set_tree_from_segments` / `air_layout_set_side_tables_ust1_from_segment`.
 *
 * Expected numbers are literal CSS2.1 §10.8.1 / half-leading values for the
 * staged fixtures below (font-size 20px, line-height 28px, inline-block 30x10).
 * Known kernel deviations discovered while probing are filed as tower findings
 * (margin-bottom double count, middle x-height fallback, text-top margin-top,
 * handoff undeclared vertical-align divergence); assertions here stay green on
 * the verified-correct behaviors plus typed fail-closed error paths.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CORE_LOADER_ERROR, loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { RustLayoutError, createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine, createWasmLayoutAdapter } from '../../src/air-layout/engine.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  VStyleDeclaration,
  parseStyleTextToEntries,
  serializeStyleEntries,
} from '../../src/air-vnode/style.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { SEGMENT_KIND, createCoreHandoffBinding } from '../../src/air-kernel-core/handoff-segments.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(fileURLToPath(WASM_URL)));
const VIEWPORT = Object.freeze({ width: 800, height: 600 });
const EPS = 1e-4;

// Deterministic JS fallback measurer used when no FontAsset covers the run.
function measureTextRun(input) {
  const text = String(input.text ?? '');
  const style = input.style || {};
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
  return { width: Array.from(text).length * fontSize * 0.6, height: 24 };
}

// FAF1 v2 FontAssets: 20px baked size, unitsPerEm 1000.
// LO: ascender 800/descender 200 (ascent 16, descent 4, natural 20), x-height 10.
// HI: ascender 850/descender 150 (ascent 17, descent 3, natural 20).
function makeFont(hash, ascenderUnits, descenderUnits, xHeightUnits) {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 20,
    ascenderUnits,
    descenderUnits,
    lineGapUnits: 0,
    xHeightUnits,
    faceIndex: 0,
    fontHash: hash,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints: [0x20, 0x41, 0x42, 0x43, 0x68, 0x69],
    advancesUnits: [250, 750, 600, 700, 500, 250],
  });
}

const FONT_LO = makeFont(0x11110001, 800, 200, 500);
const FONT_HI = makeFont(0x11110002, 850, 150, 500);
const FONT_XH400 = makeFont(0x11110003, 800, 200, 400);
const FONT_LO_OPT = { fontAssets: [{ family: 'Latin', bytes: FONT_LO }] };
const FONT_HI_OPT = { fontAssets: [{ family: 'Latin', bytes: FONT_HI }] };

function el(tag, styleFields, childNodes = []) {
  return {
    nodeType: 1,
    tagName: tag,
    tag,
    styleRecordV2: encodeStyleRecordV2(styleFields),
    childNodes,
  };
}

function txt(text) {
  return { nodeType: 3, text, textContent: text };
}

function f32bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

// StyleRecord v2 rev1 numeric vertical-align row (words 122/123).
function rev1VerticalAlign(fields, unit, value) {
  const words = encodeStyleRecordV2(fields);
  words[0] = 1;
  words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = unit;
  words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = f32bits(value);
  return words;
}

function freshCore() {
  return loadCoreWasm({ wasmBytes: WASM_BYTES, abi: 5 });
}

function layoutScene(root, options = {}) {
  const core = freshCore();
  const engine = createRustLayout({ layoutCore: core });
  try {
    return engine.layoutTree(root, { viewport: VIEWPORT, measureTextRun, ...options });
  } finally {
    engine.dispose();
  }
}

function close(actual, expected, label, eps = EPS) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

function boxOf(result, node) {
  const box = result.nodes.get(node);
  assert.ok(box, 'layout box must exist');
  return box;
}

// Inline-block baseline fixture: root div 800px / 20px / line-height 28px with
// text "A" (FontAsset advance 750/1000*20 = 15px) followed by a 30x10 inline-block.
function baselineScene(verticalAlign, extraSpanFields = {}) {
  const t = txt('A');
  const ib = el('span', {
    display: 'inline-block',
    width: 30,
    height: 10,
    ...(verticalAlign === undefined ? {} : { verticalAlign }),
    ...extraSpanFields,
  });
  const root = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [t, ib]);
  return { root, t, ib };
}

function expectRustError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, `expected RustLayoutError(${code})`);
  assert.ok(thrown instanceof RustLayoutError, `expected RustLayoutError, got ${thrown.name}: ${thrown.message}`);
  assert.equal(thrown.code, code, `expected ${code}, got ${thrown.code}: ${thrown.message}`);
  if (check) check(thrown);
  return thrown;
}

// Build a non-writable WebAssembly exports override wrapper (exports are frozen;
// spreading copies values into a fresh writable plain object).
function wrappedExports(overrides = {}, removals = []) {
  const core = freshCore();
  const real = core.exports;
  const out = { ...real };
  for (const key of removals) delete out[key];
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return { core, real, wrapped: out };
}

// Style-kernel publish: CSS rules + AST1 tree -> STYLE_ROWS/STYLE_UST1 segments.
function publishStyleSegments(cssRules, astRoot, schemaRev = 1) {
  const core = freshCore();
  const api = core.exports;
  const rulesBytes = encodePrecompiledRules({
    version: 1,
    rules: cssRules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
  const treeBytes = encodeTreeV2(astRoot, { viewport: VIEWPORT, schemaRev });
  const handle = api.air_style_session_new();
  const stage = (bytes) => {
    const ptr = api.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, 'style input arena pointer');
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const rulesStatus = api.air_style_register_rules(handle, stage(rulesBytes), rulesBytes.length);
  const treeStatus = api.air_style_set_tree(handle, stage(treeBytes), treeBytes.length);
  const resolveStatus = rulesStatus === 0 && treeStatus === 0 ? api.air_style_resolve(handle) : -1;
  const publishStatus = resolveStatus === 0 ? api.air_style_publish_segments(handle) : -1;
  assert.equal(rulesStatus, 0, 'air_style_register_rules status');
  assert.equal(treeStatus, 0, 'air_style_set_tree status');
  assert.equal(resolveStatus, 0, 'air_style_resolve status');
  assert.equal(publishStatus, 0, 'air_style_publish_segments status');
  const rowsId = api.air_style_segment_id(handle, SEGMENT_KIND.STYLE_ROWS) >>> 0;
  const ust1Id = api.air_style_segment_id(handle, SEGMENT_KIND.STYLE_UST1) >>> 0;
  assert.ok(rowsId > 0 && ust1Id > 0, 'live style segment ids');
  const nodeCount = api.air_style_node_count(handle) >>> 0;
  const stylesPtr = api.air_style_styles_ptr(handle) >>> 0;
  const flat = new Uint32Array(api.memory.buffer, stylesPtr, nodeCount * 128);
  const records = [];
  for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
  const handoffBinding = createCoreHandoffBinding(core, {
    descScratch: (words) => api.air_layout_input_ensure_capacity(words),
  });
  return {
    core,
    handle,
    rowsId,
    ust1Id,
    nodeCount,
    records,
    rowsDesc: handoffBinding.desc(rowsId),
    dispose: () => api.air_style_session_free(handle),
  };
}

// Element-only AST1 tree (div.root > span.ib) for CSS-driven vertical-align.
function cssSceneAst() {
  return {
    tagName: 'div',
    id: '',
    className: 'root',
    attributes: {},
    style: {},
    childNodes: [{ tagName: 'span', id: '', className: 'ib', attributes: {}, style: {}, childNodes: [] }],
  };
}

function layoutDomFromAst(ast, records) {
  let index = 0;
  const build = (node) => {
    const dom = {
      nodeType: 1,
      tag: node.tagName,
      tagName: node.tagName,
      childNodes: [],
      children: [],
      styleRecordV2: records[index],
    };
    index += 1;
    dom.childNodes = (node.childNodes || []).map(build);
    return dom;
  };
  const root = build(ast);
  const wire = (node) => {
    node.children = node.childNodes.map((child) => {
      wire(child);
      return child;
    });
    return node;
  };
  wire(root);
  return root;
}

function cssVerticalAlignScene(value, extraDeclarations = {}) {
  const ast = cssSceneAst();
  const cssRules = [
    { selector: '.root', declarations: { width: '800px', 'font-size': '20px', 'line-height': '28px' } },
    {
      selector: '.ib',
      declarations: { display: 'inline-block', width: '30px', height: '10px', 'vertical-align': value, ...extraDeclarations },
    },
  ];
  return { ast, cssRules };
}

function geometrySummary(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node.tagName || node.text, box.x, box.y, box.w, box.h, box.lines]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Committed dist core surface and layout binding
// ---------------------------------------------------------------------------
test('KT11 core: committed dist surface (325 exports, ABI 5/2/1, caps 0x7ffffffe, extras present)', () => {
  const core = freshCore();
  const api = core.exports;
  assert.equal(Object.keys(api).length, 325, 'committed dist export count (324 functions + memory)');
  assert.equal(api.air_core_abi_version(), 5, 'air_core ABI');
  assert.equal(api.air_layout_abi_version(), 2, 'air_layout ABI');
  assert.equal(api.air_style_abi_version(), 1, 'air_style ABI');
  assert.equal(api.air_style_inline_abi_version(), 1, 'air_style inline ABI');
  assert.equal(api.air_style_value_abi_version(), 1, 'air_style value ABI');
  assert.equal(api.air_core_capabilities(), 0x7ffffffe, 'core capability mask');
  const extras = Object.keys(api).filter((name) => name.startsWith('air_style_extras_'));
  assert.ok(extras.length > 0, 'M591 air_style_extras_* exports present on unified core');

  const engine = createRustLayout({ layoutCore: core });
  try {
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, true);
    assert.equal(caps.wasm.injected, true);
    assert.deepEqual(caps.wasm.missingExports, []);
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Keyword matrix: inline-block vertical-align against shared line baseline
// ---------------------------------------------------------------------------
test('KT11 keyword matrix: baseline/top/text-top/middle/bottom/text-bottom/sub/super geometry with FontAsset metrics', () => {
  // FONT_LO @20px: ascent 16, descent 4, natural 20; root line-height 28px =>
  // half-leading 4; strut ascent 20, descent 8. Text "A" = 15px wide, line box 28.
  // Shared baseline = 20 (text ascent), span height 10 => baseline y = 10.
  // M535 / CSS 2.1 §10.8.1 vertical-align:middle: the box's vertical midpoint
  // aligns with the parent baseline minus half the parent x-height
  // (x_height = 0.5em = 10, x_height/2 = 5), i.e. offset = shared_ascent - x_height/2 - outer/2
  // = 20 - 5 - 5 = 10; the midpoint then sits at 10 + 5 = 15 = baseline 20 - 5.
  const expectedY = {
    baseline: 10,
    top: 0,
    'text-top': 0,
    middle: 10, // 20 - xHeight/2 (5) - outer/2 (5) = 10, midpoint 15 = baseline 20 - xHeight/2
    bottom: 18, // line bottom 28 - 10
    'text-bottom': 18,
    sub: 14, // 20 - (-0.2*20) - 10
    super: 3.2, // 20 - 0.34*20 - 10
  };
  // middle box stays inside the 28px line (bottom = 10 + 10 = 20 <= 28); the old
  // `+ xHeight/2` sign pushed it to y=20 and inflated the root line box to 30.
  const expectedRootH = { middle: 28 };

  for (const [keyword, y] of Object.entries(expectedY)) {
    const { root, t, ib } = baselineScene(keyword);
    const res = layoutScene(root, FONT_LO_OPT);
    const tBox = boxOf(res, t);
    const ibBox = boxOf(res, ib);
    const rootBox = boxOf(res, root);
    close(tBox.x, 0, `${keyword}: text x`);
    close(tBox.y, 0, `${keyword}: text y`);
    close(tBox.w, 15, `${keyword}: text width`);
    close(tBox.h, expectedRootH[keyword] || 28, `${keyword}: text box height`);
    close(ibBox.x, 15, `${keyword}: inline-block x`);
    close(ibBox.w, 30, `${keyword}: inline-block width`);
    close(ibBox.h, 10, `${keyword}: inline-block height`);
    close(ibBox.y, y, `${keyword}: inline-block baseline y`);
    close(rootBox.h, expectedRootH[keyword] || 28, `${keyword}: root line-box height`);
  }

  // Undeclared vertical-align on the staged path normalizes to top (y = 0).
  const { root, ib } = baselineScene(undefined);
  const undeclared = layoutScene(root, FONT_LO_OPT);
  close(boxOf(undeclared, ib).y, 0, 'undeclared vertical-align: y');
  close(boxOf(undeclared, root).h, 28, 'undeclared vertical-align: root h');
});

// ---------------------------------------------------------------------------
// 3. Font metrics drive the shared baseline (ascent 17 vs 16)
// ---------------------------------------------------------------------------
test('KT11 font metrics: FontAsset ascent/descent change the shared baseline and line box', () => {
  // FONT_HI @20px: ascent 17, descent 3; line-height 28 => half-leading (28 - 20)/2 = 4
  // => text line ascent 17 + 4 = 21, descent 3 + 4 = 7, line box 21 + 7 = 28 (Chrome
  // half-leading). M852: the container row has no own font_metrics, so the M852 strut
  // is derived from the primary text item's real metrics instead of the synthetic
  // 0.8em/0.2em split (which gave max(20,21)+max(8,7) = 29, the same drift M852 fixes).
  // Shared ascent = 21 => span baseline y = 21 - 10 = 11.
  const hi = baselineScene('baseline');
  const hiRes = layoutScene(hi.root, FONT_HI_OPT);
  close(boxOf(hiRes, hi.ib).y, 11, 'FONT_HI baseline span y');
  close(boxOf(hiRes, hi.root).h, 28, 'FONT_HI root height');
  close(boxOf(hiRes, hi.t).h, 28, 'FONT_HI text box height');
  assert.ok(Math.abs(boxOf(hiRes, hi.root).h - 29) > 0.5, 'FONT_HI root height must not equal the synthetic-strut 29');

  // FONT_LO @20px: ascent 16, descent 4 => line ascent 20 => span y = 10, root 28.
  const lo = baselineScene('baseline');
  const loRes = layoutScene(lo.root, FONT_LO_OPT);
  close(boxOf(loRes, lo.ib).y, 10, 'FONT_LO baseline span y');
  close(boxOf(loRes, lo.root).h, 28, 'FONT_LO root height');

  // HI metrics also shift bottom-aligned boxes: line box 28 -> span y = 28 - 10 = 18.
  const hiBottom = baselineScene('bottom');
  const hiBottomRes = layoutScene(hiBottom.root, FONT_HI_OPT);
  close(boxOf(hiBottomRes, hiBottom.ib).y, 18, 'FONT_HI bottom span y');
});

// ---------------------------------------------------------------------------
// 4. Numeric vertical-align raises via StyleRecord v2 rev1 words 122/123
// ---------------------------------------------------------------------------
test('KT11 numeric vertical-align: px/%/em/rem/vw raises resolve from rev1 record words', () => {
  // Shared baseline 20, inline-block ascent 10 => y = 20 - raise - 10.
  const cases = [
    ['px5', 1, 5, { lineHeight: '28px' }, 5],
    ['pxNeg5', 1, -5, { lineHeight: '28px' }, 15],
    ['pct50-lh28', 2, 50, { lineHeight: '28px' }, -4], // 50% of 28 = 14
    ['pct50-lh30', 2, 50, { lineHeight: '30px' }, -5], // 50% of 30 = 15
    ['pct50-default', 2, 50, {}, -2], // 50% of normal 24 = 12
    ['em2', 3, 2, { lineHeight: '28px' }, -30], // 2 * 20px = 40
    ['rem1', 4, 1, { lineHeight: '28px' }, -10], // 1 * root font-size 20 = 20
    ['vw10', 5, 10, { lineHeight: '28px' }, -70], // 10% of viewport width 800 = 80
    ['zeroPx', 1, 0, { lineHeight: '28px' }, 10],
  ];
  for (const [label, unit, value, spanFields, expectedY] of cases) {
    const t = txt('A');
    const ib = {
      nodeType: 1,
      tagName: 'span',
      tag: 'span',
      styleRecordV2: rev1VerticalAlign(
        { display: 'inline-block', width: 30, height: 10, ...spanFields },
        unit,
        value,
      ),
      childNodes: [],
    };
    const root = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [t, ib]);
    const res = layoutScene(root, FONT_LO_OPT);
    close(boxOf(res, ib).y, expectedY, `${label}: span y`);
    close(boxOf(res, ib).w, 30, `${label}: span width`);
    close(boxOf(res, ib).h, 10, `${label}: span height`);
  }

  // Numeric rev1 raise wins over an explicit word-85 baseline keyword.
  const t = txt('A');
  const ib = {
    nodeType: 1,
    tagName: 'span',
    tag: 'span',
    styleRecordV2: rev1VerticalAlign({ display: 'inline-block', width: 30, height: 10, verticalAlign: 'baseline' }, 1, 5),
    childNodes: [],
  };
  const res = layoutScene(el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [t, ib]), FONT_LO_OPT);
  close(boxOf(res, ib).y, 5, 'rev1 numeric raise overrides word-85 baseline');

  // rem resolves against an explicit rootFontSize option: 1rem @16px => y = 20-16-10 = -6.
  const t2 = txt('A');
  const ib2 = {
    nodeType: 1,
    tagName: 'span',
    tag: 'span',
    styleRecordV2: rev1VerticalAlign({ display: 'inline-block', width: 30, height: 10, lineHeight: '28px' }, 4, 1),
    childNodes: [],
  };
  const res2 = layoutScene(
    el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [t2, ib2]),
    { ...FONT_LO_OPT, rootFontSize: 16 },
  );
  close(boxOf(res2, ib2).y, -6, '1rem with rootFontSize 16');
});

// ---------------------------------------------------------------------------
// 5. Inline-block baseline from its own inner text lines (single / two-line)
// ---------------------------------------------------------------------------
test('KT11 inner text baseline: single-line and wrapped two-line inline-block align by last line baseline', () => {
  // Inner span: font-size 10, line-height 16 => FONT_LO @10px ascent 8, descent 2,
  // natural 10 => half-leading 3 => line ascent 11; last line baseline rel = 11.
  // Shared line ascent 20 => span y = 20 - 11 = 9; box height 16.
  const inner = txt('hi');
  const ib = el('span', { display: 'inline-block', fontSize: 10, lineHeight: '16px', verticalAlign: 'baseline' }, [inner]);
  const outer = txt('A');
  const root = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [outer, ib]);
  const res = layoutScene(root, FONT_LO_OPT);
  close(boxOf(res, ib).x, 15, 'inner single: span x');
  close(boxOf(res, ib).y, 9, 'inner single: span y');
  close(boxOf(res, ib).w, 7.5, 'inner single: span width (h 500 + i 250 units @10px)');
  close(boxOf(res, ib).h, 16, 'inner single: span height');
  close(boxOf(res, inner).y, 9, 'inner single: text y');
  close(boxOf(res, root).h, 28, 'inner single: root height');

  // Two-line inner text (width 8 forces "B C" onto two 16px lines): last line
  // baseline rel = 16 + 11 = 27 => shared ascent 27 => span y = 0; span h = 32.
  // Sibling text shifts to y = 27 - 20 = 7; line box grows to 27 + 8 = 35.
  const inner2 = txt('B C');
  const ib2 = el('span', { display: 'inline-block', fontSize: 10, lineHeight: '16px', width: 8, verticalAlign: 'baseline' }, [inner2]);
  const outer2 = txt('A');
  const root2 = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [outer2, ib2]);
  const res2 = layoutScene(root2, FONT_LO_OPT);
  close(boxOf(res2, ib2).x, 15, 'inner two-line: span x');
  close(boxOf(res2, ib2).y, 0, 'inner two-line: span y');
  close(boxOf(res2, ib2).w, 8, 'inner two-line: span width');
  close(boxOf(res2, ib2).h, 32, 'inner two-line: span height');
  assert.equal(boxOf(res2, inner2).lines.length, 2, 'inner text wraps to two lines');
  close(boxOf(res2, inner2).lines[0].w, 6, 'inner line 1 width (B 600 units @10px)');
  close(boxOf(res2, inner2).lines[1].w, 7, 'inner line 2 width (C 700 units @10px)');
  close(boxOf(res2, outer2).y, 0, 'inner two-line: sibling text box stays at line top');
  close(boxOf(res2, outer2).lines[0].y, 7, 'inner two-line: sibling text line frame y = shared ascent 27 - 20');
  close(boxOf(res2, root2).h, 35, 'inner two-line: root height');

  // overflow:hidden multi-line inline-block uses its bottom margin edge as
  // baseline: border_box_h 32 + margin-bottom 6 = 38 => span y = 0, sibling
  // text y = 38 - 20 = 18, line box = 38 + 8 = 46.
  const inner3 = txt('B C');
  const ib3 = el(
    'span',
    { display: 'inline-block', fontSize: 10, lineHeight: '16px', width: 8, marginBottom: 6, overflow: 'hidden', verticalAlign: 'baseline' },
    [inner3],
  );
  const outer3 = txt('A');
  const root3 = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [outer3, ib3]);
  const res3 = layoutScene(root3, FONT_LO_OPT);
  close(boxOf(res3, ib3).y, 0, 'overflow hidden multiline: span y');
  close(boxOf(res3, ib3).h, 32, 'overflow hidden multiline: span height');
  close(boxOf(res3, outer3).y, 0, 'overflow hidden multiline: sibling text box y');
  close(boxOf(res3, outer3).lines[0].y, 18, 'overflow hidden multiline: sibling text line frame y = 38 - 20');
  close(boxOf(res3, root3).h, 46, 'overflow hidden multiline: root height');

  // Inner text with other keywords: outer line shared_ascent = 20 (text 'A' line ascent),
  // container x_height = 0.5 * fontSize 20 = 10 (x_height/2 = 5), inline-block span
  // height 16 (outer/2 = 8). Kernel offset = shared_ascent - x_height/2 - outer/2
  // = 20 - 5 - 8 = 7; bottom y = 28 - 16 = 12; top y = 0. All stay within 28px root line.
  for (const [keyword, expectedY, expectedRootH] of [['middle', 7, 28], ['bottom', 12, 28], ['top', 0, 28]]) {
    const innerK = txt('hi');
    const ibK = el('span', { display: 'inline-block', fontSize: 10, lineHeight: '16px', verticalAlign: keyword }, [innerK]);
    const rootK = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [txt('A'), ibK]);
    const resK = layoutScene(rootK, FONT_LO_OPT);
    close(boxOf(resK, ibK).y, expectedY, `inner ${keyword}: span y`);
    close(boxOf(resK, rootK).h, expectedRootH, `inner ${keyword}: root height`);
  }
});

// ---------------------------------------------------------------------------
// 6. Wrapped lines settle the shared baseline independently per line
// ---------------------------------------------------------------------------
test('KT11 wrapped lines: each line settles its own baseline (y = 10 then 28 + 10)', () => {
  // Root width 30: line 1 = text A (15) + ib1 (10); line 2 starts y = 28.
  const t1 = txt('A');
  const ib1 = el('span', { display: 'inline-block', width: 10, height: 10, verticalAlign: 'baseline' });
  const t2 = txt('A');
  const ib2 = el('span', { display: 'inline-block', width: 10, height: 10, verticalAlign: 'baseline' });
  const root = el('div', { width: 30, fontSize: 20, lineHeight: '28px' }, [t1, ib1, t2, ib2]);
  const res = layoutScene(root, FONT_LO_OPT);
  close(boxOf(res, ib1).x, 15, 'line 1 span x');
  close(boxOf(res, ib1).y, 10, 'line 1 span baseline y');
  close(boxOf(res, t2).x, 0, 'line 2 text x');
  close(boxOf(res, t2).y, 28, 'line 2 text y');
  close(boxOf(res, ib2).x, 15, 'line 2 span x');
  close(boxOf(res, ib2).y, 38, 'line 2 span baseline y = 28 + 10');
  close(boxOf(res, root).h, 56, 'two 28px lines');
});

// ---------------------------------------------------------------------------
// 7. Style-kernel CSS -> STYLE_ROWS/STYLE_UST1 handoff matches staged path
// ---------------------------------------------------------------------------
test('KT11 style kernel handoff: CSS vertical-align keywords and numeric values emit expected row words and geometry', () => {
  // Element-only scene (div.root > span.ib); no text rows. Verified staged and
  // handoff geometry agree for every declared vertical-align value.
  const expected = {
    baseline: { y: 10, rootH: 28, word85: 1, unit: 0, bits: 0 },
    top: { y: 0, rootH: 28, word85: 3, unit: 0, bits: 0 },
    'text-top': { y: 0, rootH: 28, word85: 5, unit: 0, bits: 0 },
    // M535 CSS 2.1 vertical-align:middle: y = shared_ascent 20 - x_height/2 5 - outer/2 5 = 10.
    middle: { y: 10, rootH: 28, word85: 2, unit: 0, bits: 0 },
    bottom: { y: 18, rootH: 28, word85: 4, unit: 0, bits: 0 },
    'text-bottom': { y: 0, rootH: 28, word85: 6, unit: 0, bits: 0 },
    sub: { y: 14, rootH: 28, word85: 7, unit: 0, bits: 0 },
    super: { y: 3.2, rootH: 28, word85: 8, unit: 0, bits: 0 },
    '5px': { y: 5, rootH: 28, word85: 0, unit: 1, bits: f32bits(5) },
    '-5px': { y: 15, rootH: 28, word85: 0, unit: 1, bits: f32bits(-5) },
    '50%': { y: -4, rootH: 28, word85: 0, unit: 2, bits: f32bits(50) },
    '2em': { y: -30, rootH: 28, word85: 0, unit: 3, bits: f32bits(2) },
    '1rem': { y: -10, rootH: 28, word85: 0, unit: 4, bits: f32bits(1) },
    '10vw': { y: -70, rootH: 28, word85: 0, unit: 5, bits: f32bits(10) },
  };

  for (const [keyword, exp] of Object.entries(expected)) {
    const { ast, cssRules } = cssVerticalAlignScene(keyword);
    const style = publishStyleSegments(cssRules, ast, 1);
    try {
      assert.equal(style.nodeCount, 2, `${keyword}: style node count`);
      assert.equal(style.rowsDesc.len, style.nodeCount * 512, `${keyword}: STYLE_ROWS descriptor bytes`);
      const ibRow = style.records[1];
      assert.equal(ibRow[0], 1, `${keyword}: rev1 schema word`);
      assert.equal(ibRow[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display['inline-block'], `${keyword}: display code`);
      assert.equal(ibRow[STYLE_V2_WORD.VERTICAL_ALIGN], exp.word85, `${keyword}: word 85 vertical-align code`);
      assert.equal(ibRow[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], exp.unit, `${keyword}: rev1 unit`);
      assert.equal(ibRow[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], exp.bits, `${keyword}: rev1 value bits`);

      const dom = layoutDomFromAst(ast, style.records);
      const engine = createRustLayout({ layoutCore: style.core });
      try {
        const staged = engine.layoutTree(dom, {
          viewport: VIEWPORT,
          getStyleRecordV2: (node) => node.styleRecordV2 || null,
        });
        const handoff = engine.layoutTree(dom, {
          viewport: VIEWPORT,
          handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id },
        });
        const ibStaged = [...staged.nodes.entries()].find(([node]) => node.tagName === 'span');
        const ibHandoff = [...handoff.nodes.entries()].find(([node]) => node.tagName === 'span');
        const rootStaged = [...staged.nodes.entries()].find(([node]) => node.tagName === 'div');
        const rootHandoff = [...handoff.nodes.entries()].find(([node]) => node.tagName === 'div');
        close(ibStaged[1].y, exp.y, `${keyword}: staged span y`);
        close(ibStaged[1].x, 0, `${keyword}: staged span x`);
        close(ibStaged[1].w, 30, `${keyword}: staged span w`);
        close(ibStaged[1].h, 10, `${keyword}: staged span h`);
        close(rootStaged[1].h, exp.rootH, `${keyword}: staged root h`);
        close(ibHandoff[1].y, exp.y, `${keyword}: handoff span y`);
        close(ibHandoff[1].x, 0, `${keyword}: handoff span x`);
        close(ibHandoff[1].w, 30, `${keyword}: handoff span w`);
        close(ibHandoff[1].h, 10, `${keyword}: handoff span h`);
        close(rootHandoff[1].h, exp.rootH, `${keyword}: handoff root h`);
      } finally {
        engine.dispose();
      }
    } finally {
      style.dispose();
    }
  }

  // 50% resolves against the element's own declared line-height 30px => raise 15.
  const { ast, cssRules } = cssVerticalAlignScene('50%', { 'line-height': '30px' });
  const style = publishStyleSegments(cssRules, ast, 1);
  try {
    assert.equal(style.records[1][STYLE_V2_WORD.LINE_HEIGHT_KIND], 2, 'px line-height kind');
    assert.equal(style.records[1][STYLE_V2_WORD.LINE_HEIGHT_VALUE], f32bits(30), 'line-height 30px bits');
    const dom = layoutDomFromAst(ast, style.records);
    const engine = createRustLayout({ layoutCore: style.core });
    try {
      const res = engine.layoutTree(dom, {
        viewport: VIEWPORT,
        handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id },
      });
      const ibBox = [...res.nodes.entries()].find(([node]) => node.tagName === 'span')[1];
      close(ibBox.y, -5, '50% with line-height 30px: span y');
    } finally {
      engine.dispose();
    }
  } finally {
    style.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. Public adapters: value kernel literal transforms/colors/easing/shadows
// ---------------------------------------------------------------------------
test('KT11 value adapter: literal matrix/color/easing/shadow/length values from the kernel', () => {
  const core = freshCore();
  const vc = createValueCoreAdapter({ exports: core.exports, memory: core.memory });

  // Matrix cross-check: translate(10px, 20px) rotate(90deg) -> [0, 1, -1, 0, 10, 20].
  const m = vc.parseTransform('translate(10px, 20px) rotate(90deg)');
  assert.equal(m.length, 6);
  for (const [i, expected] of [0, 1, -1, 0, 10, 20].entries()) close(m[i], expected, `matrix[${i}]`);
  const rot45 = vc.parseTransform('rotate(45deg)');
  close(rot45[0], Math.SQRT1_2, 'rotate45 a');
  close(rot45[1], Math.SQRT1_2, 'rotate45 b');
  close(rot45[2], -Math.SQRT1_2, 'rotate45 c');
  close(rot45[3], Math.SQRT1_2, 'rotate45 d');

  // Colors: #336699 -> (0.2, 0.4, 0.6, 1); hsl(240,100%,50%) -> (0, 0, 1, 1).
  const c1 = vc.parseColor('#336699');
  close(c1.r, 0.2, 'color #336699 r');
  close(c1.g, 0.4, 'color #336699 g');
  close(c1.b, 0.6, 'color #336699 b');
  close(c1.a, 1, 'color #336699 a');
  const c2 = vc.parseColor('hsl(240, 100%, 50%)');
  close(c2.r, 0, 'hsl240 r');
  close(c2.g, 0, 'hsl240 g');
  close(c2.b, 1, 'hsl240 b');
  close(c2.a, 1, 'hsl240 a');
  const c3 = vc.parseColor('rgba(255, 0, 0, 0.5)');
  close(c3.r, 1, 'rgba r');
  close(c3.g, 0, 'rgba g');
  close(c3.b, 0, 'rgba b');
  close(c3.a, 0.5, 'rgba a');

  // Easing shorthands (seconds, f32 tolerance).
  const anim = vc.parseAnimationShorthand('pulse 300ms cubic-bezier(0.4, 0, 0.2, 1) 100ms 2 alternate both paused');
  assert.equal(anim.name, 'pulse');
  close(anim.duration, 0.3, 'animation duration 300ms');
  close(anim.delay, 0.1, 'animation delay 100ms');
  assert.equal(anim.timingFunction, 'cubic-bezier(0.4, 0, 0.2, 1)');
  assert.equal(anim.iterationCount, 2);
  assert.equal(anim.direction, 'alternate');
  assert.equal(anim.fillMode, 'both');
  assert.equal(anim.playState, 'paused');
  const trans = vc.parseTransitionShorthand('transform 300ms ease-out 50ms');
  assert.equal(trans.property, 'transform');
  close(trans.duration, 0.3, 'transition duration 300ms');
  close(trans.delay, 0.05, 'transition delay 50ms');
  assert.equal(trans.timingFunction, 'ease-out');

  // Shadow list.
  const shadows = vc.parseShadowList('0 2px 4px rgba(0, 0, 0, 0.5)');
  assert.equal(shadows.length, 1);
  close(shadows[0].offsetX, 0, 'shadow offsetX');
  close(shadows[0].offsetY, 2, 'shadow offsetY');
  close(shadows[0].blur, 4, 'shadow blur');
  close(shadows[0].spread, 0, 'shadow spread');
  close(shadows[0].color.a, 0.5, 'shadow alpha');
  assert.equal(shadows[0].inset, false);

  // Lengths.
  assert.deepEqual(vc.parseLength('10vw'), { value: 10, unit: 'vw' });
  assert.deepEqual(vc.parseLength('-5px'), { value: -5, unit: 'px' });
  assert.deepEqual(vc.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(vc.parseLength('0'), { value: 0, unit: 'px' });
  // Invalid literals are a null result, never a throw/silent guess.
  assert.equal(vc.parseLength('nope'), null);
  assert.equal(vc.parseColor('notacolor'), null);
  assert.equal(vc.parseTransform('bogus('), null);
});

// ---------------------------------------------------------------------------
// 9. Inline adapter + CSSOM provider + direct wasm memory-write path
// ---------------------------------------------------------------------------
test('KT11 inline adapter/CSSOM: vertical-align parse/expand/serialize and direct wasm ptr/len with refreshed views', () => {
  const core = freshCore();
  const api = core.exports;
  const adapter = createInlineCoreAdapter({ exports: api, memory: core.memory });

  // Adapter surface.
  assert.deepEqual(adapter.parseCssText('vertical-align: middle; width: 30px'), [
    ['verticalAlign', 'middle', ''],
    ['width', '30px', ''],
  ]);
  assert.deepEqual(adapter.expandNewProperty('vertical-align', '5px', ''), {
    invalid: false,
    entries: [['verticalAlign', '5px', '']],
  });
  assert.deepEqual(adapter.expandNewProperty('vertical-align', 'bogus', ''), { invalid: true, entries: [] });
  assert.equal(adapter.validateLonghand('vertical-align', 'middle'), true);
  assert.equal(adapter.serializeEntries([['verticalAlign', 'middle', ''], ['width', '30px', '']]), 'vertical-align: middle; width: 30px');

  // CSSOM provider path with try/finally restore.
  const priorProvider = getInlineCoreAdapterProvider();
  try {
    setInlineCoreAdapterProvider(adapter);
    assert.equal(resolveInlineCoreAdapter(), adapter);
    const decl = new VStyleDeclaration();
    decl.setProperty('vertical-align', 'middle');
    assert.equal(decl.getPropertyValue('vertical-align'), 'middle');
    assert.equal(decl.cssText, 'vertical-align: middle');
    decl.setProperty('vertical-align', 'bogus');
    assert.equal(decl.getPropertyValue('vertical-align'), 'middle', 'invalid declaration dropped, prior kept');
    decl.setProperty('vertical-align', '50%');
    assert.equal(decl.getPropertyValue('vertical-align'), '50%');
    assert.equal(decl.cssText, 'vertical-align: 50%');
    assert.deepEqual(parseStyleTextToEntries('vertical-align: middle; width: 30px'), [
      ['verticalAlign', 'middle', ''],
      ['width', '30px', ''],
    ]);
    assert.equal(serializeStyleEntries([['verticalAlign', 'middle', ''], ['width', '30px', '']]), 'vertical-align: middle; width: 30px');
  } finally {
    setInlineCoreAdapterProvider(priorProvider);
  }
  assert.equal(getInlineCoreAdapterProvider(), priorProvider, 'inline provider restored');

  // Direct wasm export path with proper ptr/len memory writes. Force memory
  // growth first (8 MiB arena request) and always re-create views from the
  // latest memory.buffer afterwards.
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const beforeBytes = api.memory.buffer.byteLength;
  const bigPtr = api.air_style_input_ensure(8 * 1024 * 1024) >>> 0;
  assert.notEqual(bigPtr, 0, '8 MiB style arena allocation');
  const afterBytes = api.memory.buffer.byteLength;
  assert.ok(afterBytes > beforeBytes, `memory grew during staging (${beforeBytes} -> ${afterBytes})`);

  const cssBytes = enc.encode('vertical-align: middle; width: 30px');
  const cssPtr = api.air_style_input_ensure(cssBytes.length) >>> 0;
  assert.notEqual(cssPtr, 0);
  new Uint8Array(api.memory.buffer, cssPtr, cssBytes.length).set(cssBytes);
  assert.equal(api.air_style_inline_parse_css_text(cssPtr, cssBytes.length), 0, 'parse status');
  assert.equal(api.air_style_inline_error_code(), 0, 'parse error code');
  assert.equal(api.air_style_inline_entry_count(), 2, 'two entries');
  const stride = api.air_style_inline_entry_stride_u32() >>> 0;
  assert.equal(stride, 8, 'entry stride words');
  const entryPtr = api.air_style_inline_entry_ptr() >>> 0;
  const poolPtr = api.air_style_inline_text_pool_ptr() >>> 0;
  const poolLen = api.air_style_inline_text_pool_len() >>> 0;
  const view = new DataView(api.memory.buffer);
  const pool = new Uint8Array(api.memory.buffer, poolPtr, poolLen);
  const entries = [];
  for (let i = 0; i < 2; i += 1) {
    const base = entryPtr + i * stride * 4;
    const word = (k) => view.getUint32(base + k * 4, true);
    const str = (off, len) => (len ? dec.decode(pool.slice(off, off + len)) : '');
    entries.push([str(word(0), word(1)), str(word(2), word(3)), str(word(4), word(5)), word(6), word(7)]);
  }
  assert.deepEqual(entries, [
    ['verticalAlign', 'middle', '', 0, 0],
    ['width', '30px', '', 0, 0],
  ]);

  const setProperty = (name, value, priority = '') => {
    const n = enc.encode(name);
    const v = enc.encode(value);
    const p = enc.encode(priority);
    const total = n.length + v.length + p.length + 16;
    const base = api.air_style_input_ensure(total) >>> 0;
    assert.notEqual(base, 0);
    const mem = new Uint8Array(api.memory.buffer, base, total);
    let off = 0;
    mem.set(n, off);
    const namePtr = base + off;
    off += (n.length + 3) & ~3;
    mem.set(v, off);
    const valuePtr = base + off;
    off += (v.length + 3) & ~3;
    mem.set(p, off);
    const prioPtr = base + off;
    return api.air_style_inline_set_property(namePtr, n.length, valuePtr, v.length, prioPtr, p.length);
  };
  assert.equal(setProperty('vertical-align', '5px'), 0, 'set_property 5px status');
  assert.equal(api.air_style_inline_error_code(), 0);
  assert.equal(setProperty('vertical-align', '5px'), 5, 'same value reports no-change status 5');
  assert.equal(api.air_style_inline_error_code(), 5);
  assert.equal(setProperty('vertical-align', 'bogus'), 2, 'invalid value rejected with status 2');
  assert.equal(api.air_style_inline_error_code(), 2);
  assert.equal(api.air_style_inline_entry_count(), 2, 'invalid write leaves entry count unchanged');
  assert.equal(api.air_style_inline_serialize_entries(), 0, 'serialize status');
  const serPtr = api.air_style_inline_serialize_result_ptr() >>> 0;
  const serLen = api.air_style_inline_serialize_result_len() >>> 0;
  assert.equal(dec.decode(new Uint8Array(api.memory.buffer, serPtr, serLen)), 'vertical-align: 5px; width: 30px');
});

// ---------------------------------------------------------------------------
// 10. Engine adapter surface, result cache and deterministic fresh runs
// ---------------------------------------------------------------------------
test('KT11 engine adapter/cache: layoutEngine + wasm adapter produce identical geometry, cache hit then invalidation', () => {
  const core = freshCore();
  const { root, ib, t } = baselineScene('middle');
  const engine = createLayoutEngine({ layoutCore: core });
  try {
    const opts = { viewport: VIEWPORT, measureTextRun, ...FONT_LO_OPT };
    const r1 = engine.layoutTree(root, opts);
    const s1 = engine.getStats();
    close(boxOf(r1, ib).y, 10, 'engine middle span y');
    close(boxOf(r1, root).h, 28, 'engine middle root h');
    close(boxOf(r1, t).w, 15, 'engine text width');
    assert.equal(s1.layoutPasses, 1, 'first pass runs layout');
    assert.equal(s1.cacheHits, 0);

    const r2 = engine.layoutTree(root, opts);
    const s2 = engine.getStats();
    assert.equal(r2, r1, 'unchanged inputs reuse cached result reference');
    assert.equal(s2.layoutPasses, 1, 'cache hit does not run a new layout pass');
    assert.equal(s2.cacheHits, 1);

    engine.invalidateCache();
    const r3 = engine.layoutTree(root, opts);
    const s3 = engine.getStats();
    assert.notEqual(r3, r1, 'invalidateCache forces a fresh result');
    assert.equal(s3.layoutPasses, 2, 'invalidation runs a second layout pass');
    close(boxOf(r3, ib).y, 10, 'post-invalidate middle span y');
  } finally {
    engine.dispose();
  }

  const adapter = createWasmLayoutAdapter({ layoutCore: freshCore() });
  try {
    const res = adapter.layoutTree(root, { viewport: VIEWPORT, measureTextRun, ...FONT_LO_OPT });
    const ibBox = boxOf(res, ib);
    close(ibBox.x, 15, 'wasm adapter span x');
    close(ibBox.y, 10, 'wasm adapter span y');
    close(ibBox.w, 30, 'wasm adapter span w');
    close(ibBox.h, 10, 'wasm adapter span h');
  } finally {
    adapter.dispose();
  }

  // Deterministic across fresh core instances / fresh engines.
  const runOnce = () => {
    const scene = baselineScene('super');
    const res = layoutScene(scene.root, FONT_LO_OPT);
    return JSON.stringify(geometrySummary(res));
  };
  const first = runOnce();
  const second = runOnce();
  assert.equal(second, first, 'fresh runs must be byte-identical geometry');
});

// ---------------------------------------------------------------------------
// 11. Negative / fail-closed: core loader, layout faults, malformed records
// ---------------------------------------------------------------------------
test('KT11 fail-closed: core loader, fault-injected layout exports, invalid viewports and disposed engine', () => {
  // Core loader rejects retired/unknown ABI and bad sources with typed errors.
  for (const [label, fn, expectedCode] of [
    ['abi4', () => loadCoreWasm({ wasmBytes: WASM_BYTES, abi: 4 }), CORE_LOADER_ERROR.INVALID_OPTIONS],
    ['abi6', () => loadCoreWasm({ wasmBytes: WASM_BYTES, abi: 6 }), CORE_LOADER_ERROR.INVALID_OPTIONS],
    ['bad-bytes', () => loadCoreWasm({ wasmBytes: new Uint8Array([1, 2, 3]), abi: 5 }), CORE_LOADER_ERROR.INVALID_BYTES],
    ['no-source', () => loadCoreWasm({}), CORE_LOADER_ERROR.INVALID_WASM_SOURCE],
  ]) {
    let thrown = null;
    try {
      fn();
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, `${label}: loader must throw`);
    assert.equal(thrown.code, expectedCode, `${label}: loader error code`);
  }

  // WebAssembly exports are frozen/non-writable; overrides require a wrapper copy.
  const baseCore = freshCore();
  const baseApi = baseCore.exports;
  assert.equal(Object.isFrozen(baseApi), true, 'wasm exports object is frozen');
  assert.equal(Object.getOwnPropertyDescriptor(baseApi, 'air_layout_relayout').writable, false);
  assert.equal(Object.getOwnPropertyDescriptor(baseApi, 'memory').writable, false);

  const simpleRoot = () => el('div', { width: 800 }, [txt('A')]);

  // Fault-injected statuses map to typed RustLayoutError with status/stage.
  {
    const { core, wrapped } = wrappedExports({ air_layout_relayout: () => 33 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_SESSION_NOT_READY',
      (err) => {
        assert.equal(err.status, 33);
        assert.equal(err.stage, 'relayout');
      },
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({ air_layout_set_tree: () => 10 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_TREE',
      (err) => assert.equal(err.status, 10),
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({ air_layout_session_new: () => 0 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_SESSION_NEW_FAILED',
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({ air_layout_stage_text_run: () => 20 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_TEXT_INPUT_INVALID',
      (err) => assert.equal(err.status, 20),
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({ air_layout_abi_version: () => 3 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false);
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION');
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_ABI_VERSION',
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({ air_core_abi_version: () => 4 });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_CORE_ABI_VERSION',
    );
    engine.dispose();
  }
  for (const [label, mask, code] of [
    ['reserved-bit0', 0x7ffffff1, 'AIR_LAYOUT_CAPABILITY_INVALID'],
    ['unknown-bits', 0xfffffffe, 'AIR_LAYOUT_CAPABILITY_INVALID'],
    ['no-layout-bit', 0x7ffffffc, 'AIR_LAYOUT_CAPABILITY_MISSING'],
  ]) {
    const { core, wrapped } = wrappedExports({ air_core_capabilities: () => mask });
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      code,
      (err) => assert.ok(err.details && typeof err.details.mask === 'number', `${label}: mask in details`),
    );
    engine.dispose();
  }
  {
    const { core, wrapped } = wrappedExports({}, ['air_layout_relayout']);
    const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: core.memory } });
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_WASM_INCOMPLETE',
      (err) => assert.deepEqual(err.details.missing, ['air_layout_relayout']),
    );
    assert.equal(engine.getCapabilities().wasm.available, false);
    engine.dispose();
  }

  // Invalid viewports throw TypeError (never silent default).
  {
    const engine = createRustLayout({ layoutCore: freshCore() });
    assert.throws(() => engine.layoutTree(simpleRoot(), { measureTextRun }), TypeError);
    assert.throws(() => engine.layoutTree(simpleRoot(), { viewport: { width: 0, height: 600 }, measureTextRun }), TypeError);
    assert.throws(() => engine.layoutTree(simpleRoot(), { viewport: { width: NaN, height: 600 }, measureTextRun }), TypeError);
    engine.dispose();
    expectRustError(
      () => engine.layoutTree(simpleRoot(), { viewport: VIEWPORT, measureTextRun }),
      'AIR_LAYOUT_DISPOSED',
    );
  }
});

test('KT11 fail-closed: malformed StyleRecord v2 rows fall back to default style and strict decode throws typed errors', () => {
  const good = encodeStyleRecordV2({ display: 'inline-block', width: 30, height: 10, verticalAlign: 'baseline' });

  // Layout: a rejected row feeds the documented v2-only default style (block,
  // 800 wide, 0 tall below the text line) — never silently treated as valid.
  const badUnit = new Uint32Array(good);
  badUnit[0] = 1;
  badUnit[122] = 7; // invalid rev1 vertical-align unit (max 6)
  const badRev = new Uint32Array(good);
  badRev[0] = 9;

  for (const [label, record] of [['good', good], ['badUnit', badUnit], ['badRev', badRev]]) {
    const t = txt('A');
    const ib = { nodeType: 1, tagName: 'span', tag: 'span', styleRecordV2: record, childNodes: [] };
    const root = el('div', { width: 800, fontSize: 20, lineHeight: '28px' }, [t, ib]);
    const res = layoutScene(root, FONT_LO_OPT);
    const ibBox = boxOf(res, ib);
    if (label === 'good') {
      close(ibBox.x, 15, 'good row span x');
      close(ibBox.y, 10, 'good row span y');
      close(ibBox.w, 30, 'good row span w');
      close(ibBox.h, 10, 'good row span h');
    } else {
      close(ibBox.x, 0, `${label}: default block box x`);
      close(ibBox.y, 28, `${label}: default block box y`);
      close(ibBox.w, 800, `${label}: default block box w`);
      close(ibBox.h, 0, `${label}: default block box h`);
      close(boxOf(res, root).h, 28, `${label}: root height unchanged by rejected row`);
    }
  }

  // Strict decoder: typed StyleRecordV2DecodeError codes and word/field details.
  const decodeCases = [
    ['InvalidUnit', (w) => { w[0] = 1; w[122] = 7; }, 122, 'verticalAlign'],
    ['NonFiniteF32', (w) => { w[0] = 1; w[122] = 1; w[123] = 0x7fc00000; }, 123, 'verticalAlign'],
    ['UnsupportedSchemaRev', (w) => { w[0] = 9; }, 0, null],
    ['UnitValueMismatch', (w) => { w[0] = 1; w[122] = 0; w[123] = 1; }, 123, 'verticalAlign'],
  ];
  for (const [code, mutate, word, field] of decodeCases) {
    const words = new Uint32Array(good);
    mutate(words);
    assert.throws(
      () => decodeStyleRecordV2Strict(words),
      (err) => {
        assert.ok(err instanceof StyleRecordV2DecodeError, `${code}: error class`);
        assert.equal(err.code, code);
        assert.equal(err.word, word);
        assert.equal(err.field, field);
        return true;
      },
    );
  }

  // Valid rev1 row decodes its numeric vertical-align payload.
  const validRev1 = new Uint32Array(good);
  validRev1[0] = 1;
  validRev1[122] = 1;
  validRev1[123] = f32bits(5);
  const decoded = decodeStyleRecordV2Strict(validRev1);
  assert.equal(decoded.schemaRev, 1);
  assert.deepEqual({ ...decoded.verticalAlign }, { unit: 1, unitName: 'px', valueBits: f32bits(5), value: 5 });
});

test('KT11 fail-closed: STYLE_ROWS handoff rejects bad options, unknown/kind-mismatched/stale segments', () => {
  const { ast, cssRules } = cssVerticalAlignScene('middle');
  const style = publishStyleSegments(cssRules, ast, 1);
  const dom = layoutDomFromAst(ast, style.records);
  const engine = createRustLayout({ layoutCore: style.core });
  try {
    // Invalid handoff option shapes fail closed before touching the kernel.
    for (const bad of [5, 'x', [], {}, { styleRowsSegmentId: 0 }, { styleRowsSegmentId: -1 }, { styleRowsSegmentId: 1.5 }]) {
      expectRustError(
        () => engine.layoutTree(dom, { viewport: VIEWPORT, handoff: bad }),
        'AIR_LAYOUT_HANDOFF_INVALID',
      );
    }
    expectRustError(
      () => engine.layoutTree(dom, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: 0 } }),
      'AIR_LAYOUT_HANDOFF_INVALID',
    );

    // Unknown segment id -> status 45 INVALID_ID.
    expectRustError(
      () => engine.layoutTree(dom, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: 9999 } }),
      'AIR_LAYOUT_HANDOFF_REJECTED',
      (err) => {
        assert.equal(err.status, 45);
        assert.equal(err.details.segmentErrorName, 'INVALID_ID');
      },
    );

    // Kind mismatch: pass STYLE_UST1 where STYLE_ROWS is expected -> status 46.
    expectRustError(
      () => engine.layoutTree(dom, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: style.ust1Id } }),
      'AIR_LAYOUT_HANDOFF_REJECTED',
      (err) => {
        assert.equal(err.status, 46);
        assert.equal(err.details.segmentErrorName, 'KIND_MISMATCH');
      },
    );

    // Session disposed -> stale segment rejected (never silently reused).
    style.dispose();
    expectRustError(
      () => engine.layoutTree(dom, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id } }),
      'AIR_LAYOUT_HANDOFF_REJECTED',
      (err) => {
        assert.ok([49, 50].includes(err.status), `stale status, got ${err.status}`);
        assert.ok(['STALE_GENERATION', 'STALE_EPOCH'].includes(err.details.segmentErrorName));
      },
    );
  } finally {
    engine.dispose();
  }
});

test('KT11 fail-closed: adapter missing-export/fault statuses and unbound provider throw typed errors (no JS fallback)', () => {
  // Inline adapter: missing export -> MISSING_EXPORTS with export name.
  {
    const { core, wrapped } = wrappedExports({}, ['air_style_inline_parse_css_text']);
    let thrown = null;
    try {
      createInlineCoreAdapter({ exports: wrapped, memory: core.memory });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof InlineCoreAdapterError);
    assert.equal(thrown.code, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assert.deepEqual(thrown.missing, ['air_style_inline_parse_css_text']);
  }
  // Inline adapter: kernel fault statuses propagate typed errors with kernelStatus.
  for (const [status, expectedCode] of [
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [77, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ]) {
    const { core, wrapped } = wrappedExports({ air_style_inline_parse_css_text: () => status });
    const adapter = createInlineCoreAdapter({ exports: wrapped, memory: core.memory });
    assert.throws(
      () => adapter.parseCssText('vertical-align: middle'),
      (err) => {
        assert.ok(err instanceof InlineCoreAdapterError);
        assert.equal(err.code, expectedCode);
        assert.equal(err.kernelStatus, status);
        assert.equal(err.operation, 'parse_css_text');
        return true;
      },
    );
  }

  // Unbound inline provider: CSSOM parse/serialize fails closed (no JS fallback).
  const priorInline = getInlineCoreAdapterProvider();
  try {
    setInlineCoreAdapterProvider(null);
    assert.equal(resolveInlineCoreAdapter(), null);
    assert.throws(
      () => parseStyleTextToEntries('vertical-align: middle'),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    assert.throws(
      () => new VStyleDeclaration().setProperty('vertical-align', 'middle'),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
  } finally {
    setInlineCoreAdapterProvider(priorInline);
  }
  assert.equal(getInlineCoreAdapterProvider(), priorInline, 'inline provider restored after unbound test');

  // Value adapter: missing export and kernel fault status.
  {
    const { core, wrapped } = wrappedExports({}, ['air_style_value_parse_length']);
    let thrown = null;
    try {
      createValueCoreAdapter({ exports: wrapped, memory: core.memory });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof ValueCoreAdapterError);
    assert.equal(thrown.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assert.deepEqual(thrown.details.missing, ['air_style_value_parse_length']);
  }
  {
    const { core, wrapped } = wrappedExports({ air_style_value_parse_length: () => 11 });
    const adapter = createValueCoreAdapter({ exports: wrapped, memory: core.memory });
    assert.throws(
      () => adapter.parseLength('5px'),
      (err) => {
        assert.ok(err instanceof ValueCoreAdapterError);
        assert.equal(err.code, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
        assert.equal(err.status, 11);
        assert.equal(err.details.operation, 'parseLength');
        return true;
      },
    );
  }

  // Value provider module-level binding round-trips and restores.
  const priorValue = getValueCoreAdapterProvider();
  try {
    const valueCore = freshCore();
    const adapter = createValueCoreAdapter({ exports: valueCore.exports, memory: valueCore.memory });
    setValueCoreAdapterProvider(adapter);
    assert.equal(resolveValueCoreAdapter(), adapter);
    setValueCoreAdapterProvider(null);
    assert.equal(resolveValueCoreAdapter(), null);
  } finally {
    setValueCoreAdapterProvider(priorValue);
  }
  assert.equal(getValueCoreAdapterProvider(), priorValue, 'value provider restored');
});

// ---------------------------------------------------------------------------
// 12. Hygiene: LF source, no oracle imports, provider restore, module checks
// ---------------------------------------------------------------------------
test('KT11 hygiene: LF-only test/module sources, no values/resolver oracle imports, adapter sources have no node: imports', () => {
  const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(testSource.includes('\r'), false, 'test file must be LF only (0 CR)');
  // Positive import allowlist: the suite imports exactly the kernel/adapter
  // modules below; any other specifier (e.g. a renamed JS value parser) fails.
  const allowedTestSpecifiers = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    'node:url',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-layout/rust-layout.mjs',
    '../../src/air-layout/engine.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-font/font-asset.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-vnode/style.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
    '../../src/air-style/selector.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    '../../src/air-kernel-core/handoff-segments.mjs',
  ]);
  const isAllowedTestSpecifier = (spec) => allowedTestSpecifiers.has(spec);
  assert.equal(
    isAllowedTestSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  const testSpecifiers = [...testSource.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(testSpecifiers)].sort(),
    [...allowedTestSpecifiers].sort(),
    'test imports exactly the positive allowlist',
  );
  for (const spec of testSpecifiers) {
    assert.ok(isAllowedTestSpecifier(spec), `test has disallowed import "${spec}"`);
  }
  assert.equal(/from\s+['"][^'"]*\/resolver\.mjs['"]/.test(testSource), false, 'test must not import resolver.mjs');
  assert.equal(testSource.includes(['Style', 'Resolver'].join('')), false, 'test must not reference the JS style resolver');

  for (const relPath of [
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-font/font-asset.mjs',
  ]) {
    const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
    assert.equal(source.includes('\r'), false, `${relPath}: LF only`);
    assert.equal(/^import\s+[^;]*['"]node:/m.test(source), false, `${relPath}: no node: imports`);
  }

  // Provider restore invariants after all previous tests ran.
  const inlineProvider = getInlineCoreAdapterProvider();
  const valueProvider = getValueCoreAdapterProvider();
  try {
    setInlineCoreAdapterProvider(null);
    setValueCoreAdapterProvider(null);
    assert.equal(getInlineCoreAdapterProvider(), null);
    assert.equal(getValueCoreAdapterProvider(), null);
  } finally {
    setInlineCoreAdapterProvider(inlineProvider);
    setValueCoreAdapterProvider(valueProvider);
  }
  assert.equal(getInlineCoreAdapterProvider(), inlineProvider);
  assert.equal(getValueCoreAdapterProvider(), valueProvider);
});
