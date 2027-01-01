// M1441: max-width enforcement across shrink-to-fit / flex / grid / inline-block
// and min/max-width math-length decomposition; sheep-sheep `.tagline` repro.
//
// The sheep menu `.tagline` (games/sheep-sheep/styles.css:107) has `max-width:
// 540px; margin: 0 auto 20px;` inside `.menu-card { width: min(100%, 780px);
// padding: 30px 34px; border: 1px; text-align: center }` inside `.screen
// { position: fixed; inset: 0; display: grid; place-items: center; padding:
// 24px }`. At 1000x900 the card content box is 710px and the tagline must be
// clamped to 540px and wrap into 2 lines (line 1 ending 第几, line 2 层？);
// the M1404 split attaches the per-line text slices (non-enumerable `text`).
//
// Pure Node, real `layoutText` measurer with deterministic metrics:
// CJK = fontSize, space = 0.28em, uppercase = 0.62em, digits = 0.55em,
// lowercase/other = 0.5em.
import './wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_V2_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_KIND,
} from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { getStyleRecordV2Interner } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_INLINE_PROVIDER = getInlineCoreAdapterProvider();
const PRIOR_VALUE_PROVIDER = getValueCoreAdapterProvider();
const evaluateCalc = (text, ctx) => VALUE_CORE_ADAPTER.evaluateCalc(text, ctx);

before(() => {
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});

after(() => {
  setInlineCoreAdapterProvider(PRIOR_INLINE_PROVIDER);
  setValueCoreAdapterProvider(PRIOR_VALUE_PROVIDER);
});

const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const VP1000 = { width: 1000, height: 900, dpr: 1 };
const VP800 = { width: 800, height: 997, dpr: 1 };
const EPS = 0.5;

function realAdvance(face, cp) {
  if (cp >= 0x2e80) return face.sizePx;
  if (cp === 0x20) return face.sizePx * 0.28;
  if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
  if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
  return face.sizePx * 0.5;
}

function makeRealMeasurer() {
  const fn = (input) => {
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    const ta = style.textAlign;
    const textAlign = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
    const wsRaw = style.whiteSpace;
    const whiteSpace = typeof wsRaw === 'string' ? wsRaw : (WS_NAMES[wsRaw] || 'normal');
    const mw = Number.isFinite(input.maxWidth) ? input.maxWidth : input.availableWidth;
    const r = layoutText({
      text: String(input.text ?? ''),
      font: { sizePx },
      letterSpacing: Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0,
      lineHeightPx,
      whiteSpace,
      textAlign,
      ...(Number.isFinite(mw) && mw >= 0 ? { maxWidth: mw } : {}),
      metricsProvider: {
        getAdvance: realAdvance,
        getMetrics: () => ({ ascentPx: 0.88 * sizePx, descentPx: 0.12 * sizePx, lineGapPx: 0 }),
        getKern: () => 0,
      },
    });
    return {
      width: r.width,
      height: r.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
    };
  };
  return fn;
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  const cn = node.getAttribute?.('class') || node.className || '';
  if (String(cn).split(/\s+/).includes(cls)) return node;
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function findByTag(node, tag) {
  if (!node || typeof node !== 'object') return null;
  if (String(node.tagName || '').toUpperCase() === tag.toUpperCase()) return node;
  for (const child of node.childNodes || []) {
    const found = findByTag(child, tag);
    if (found) return found;
  }
  return null;
}

// Kernel resolver view plus a typed math-length adapter: `getComputedExtraStyle`
// exposes the SCX1 `math.*` expression strings; the test decomposes those into
// the CSS-spec `{ pct, px }` / branch table air-layout folds against the
// containing block (arithmetic only — the bound value-core adapter's `evaluateCalc`).
function evaluateExpression(text, percentBase) {
  const res = evaluateCalc(text, { parentFontSize: 16, rootFontSize: 16, viewport: VP1000, percentBase });
  return res && res.unit === 'px' && Number.isFinite(res.value) ? res.value : null;
}

function decomposeConstraintMath(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const m = /^(min|max|clamp|calc)\s*\(/i.exec(trimmed);
  if (!m) return null;
  const type = m[1].toLowerCase();
  const out = { type, expression: trimmed };
  if (type === 'calc') {
    const v0 = evaluateExpression(trimmed, 0);
    if (v0 === null) return null;
    out.px = v0;
    const v100 = evaluateExpression(trimmed, 100);
    if (v100 !== null) out.pct = v100 - v0;
    return out;
  }
  const open = trimmed.indexOf('(');
  let depth = 0;
  let close = -1;
  for (let i = open; i < trimmed.length; i += 1) {
    if (trimmed[i] === '(') depth += 1;
    else if (trimmed[i] === ')') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close <= open) return null;
  const args = [];
  let start = open + 1;
  let argDepth = 0;
  for (let i = open + 1; i < close; i += 1) {
    const ch = trimmed[i];
    if (ch === '(') argDepth += 1;
    else if (ch === ')') argDepth -= 1;
    else if (ch === ',' && argDepth === 0) {
      args.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(trimmed.slice(start, close).trim());
  const expected = type === 'clamp' ? 3 : 2;
  if (args.length !== expected) return null;
  const branches = args.map((arg) => {
    const b0 = evaluateExpression(arg, 0);
    const b100 = evaluateExpression(arg, 100);
    if (b0 === null || b100 === null) return null;
    return { pct: b100 - b0, px: b0 };
  });
  if (branches.some((b) => b === null)) return null;
  out.branches = branches;
  const firstPx = branches[0] ? branches[0].px : 0;
  out.px = firstPx;
  return out;
}

const MATH_LENGTH_KEYS = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'];

function mathDecompsOf(harness, node) {
  if (!node || typeof node !== 'object') return undefined;
  const extra = harness.getComputedExtraStyle(node);
  if (!extra || !extra.math) return undefined;
  const out = {};
  for (const key of MATH_LENGTH_KEYS) {
    const value = extra.math[key];
    if (typeof value !== 'string') continue;
    const d = decomposeConstraintMath(value);
    if (d) out[key] = d;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mathLayoutStyleSource(harness) {
  const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
  return {
    ...view,
    _lookupSideEntry(node) {
      if (!node || typeof node !== 'object') return null;
      const extra = harness.getComputedExtraStyle(node);
      const effective = new Map();
      if (extra && extra.math) {
        for (const [key, value] of Object.entries(extra.math)) {
          if (typeof value === 'string') {
            effective.set(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), value);
          }
        }
      }
      return {
        effective,
        mathLengthDecomps: mathDecompsOf(harness, node) || null,
        fontSize: 16,
        rootFontSizeForChildren: 16,
      };
    },
  };
}

// Seed the decoded string pools on the side tables before layout consumes them
// (mirrors the assembly's kernel side-table seeding: the kernel returns the
// pools and rust-layout remaps string ids through the same interner).
function seedSideTablePools(tables) {
  if (!tables || typeof tables !== 'object') return tables;
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch {
    return tables;
  }
  if (!interner || typeof interner !== 'object') return tables;
  for (const key of ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']) {
    const pool = tables[key];
    if (!Array.isArray(pool)) continue;
    const map = interner[key];
    if (!(map instanceof Map)) continue;
    for (let i = 0; i < pool.length; i += 1) {
      const text = pool[i];
      if (typeof text === 'string' && !map.has(text)) map.set(text, i + 1);
    }
  }
  return tables;
}

function layoutWithResolver(html, css, viewport, findTarget) {
  const doc = buildDocumentFromHtml(html);
  const compiled = compileCssTextsToRules([css]);
  assert.equal(compiled.stats.skippedRules, 0, 'CSS rules compile without skips');
  const harness = createKernelTestHarness(compiled.rules);
  const measureTextRun = makeRealMeasurer();
  try {
    harness.resolveTree(doc.documentElement, { viewport });
    const rows = new Map(harness.resolveTree(doc.documentElement, { viewport }).stylesV2);
    const hooks = createResolverLayoutHooks(mathLayoutStyleSource(harness), { viewport });
    const engine = createLayoutEngine({ measureTextRun });
    try {
      const ctx = buildLayoutCallContext({
        viewport,
        getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
        getStyleRecordV2SideTables: () => seedSideTablePools(harness.getStyleRecordV2SideTables()),
        // Constraint-math decompositions (min/max-width/height) derived from the
        // kernel SCX1 `math.*` expression strings; explicit call hooks win over
        // the layout-options hook chain (which only covers box width/height/inset).
        getMathLengthDecomps: (node) => mathDecompsOf(harness, node),
        measureTextRun,
      }, hooks, {}, viewport);
      const res = engine.layoutTree(doc.documentElement, ctx);
      const target = findTarget(doc.documentElement);
      const targetMath = target ? harness.getComputedExtraStyle(target).math : null;
      return {
        doc,
        res,
        target,
        recOf: (node) => rows.get(node) || null,
        mathOf: () => targetMath,
      };
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
}

// Verbatim excerpt of games/sheep-sheep/styles.css for the menu card +
// `.tagline` (unrelated rules omitted). The `@media (max-width: 700px)`
// `.tagline { font-size: 13px }` override must NOT apply at 1000/800 widths.
const SHEEP_CSS = `
:root {
  --accent: #a6e15c;
  --muted: #a8bdb2;
  --text: #f2f7ef;
  --line: rgba(180, 240, 200, .18);
  --panel: rgba(11, 26, 23, .9);
  --panel-2: rgba(20, 42, 36, .92);
  --radius: 22px;
  --shadow: 0 18px 50px rgba(0, 0, 0, .38);
}
* { box-sizing: border-box; }
html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
body {
  background: #0b1815;
  color: var(--text);
  font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
  font-size: 15px;
  user-select: none;
}
h1, h2, p { margin-top: 0; }
.screen {
  position: fixed; inset: 0; z-index: 30; display: grid; place-items: center;
  padding: 24px; background: rgba(5, 14, 12, .58);
}
.card, .menu-card {
  width: min(100%, 700px); max-height: calc(100vh - 40px); overflow-y: auto;
  padding: 30px 34px; border: 1px solid var(--line); border-radius: var(--radius);
  background: linear-gradient(160deg, var(--panel-2), var(--panel));
  box-shadow: var(--shadow); text-align: center;
}
.menu-card { width: min(100%, 780px); }
.tagline { color: var(--muted); margin: 0 auto 20px; max-width: 540px; line-height: 1.65; }
.tagline b { color: var(--accent); }
@media (max-width: 700px) {
  .card, .menu-card { padding: 22px 18px; border-radius: 18px; }
  .tagline { font-size: 13px; }
}
@media (max-height: 560px) {
  .menu-card { padding: 16px 20px; }
  .tagline { margin-bottom: 10px; }
}
`;

const SHEEP_TAGLINE_TEXT = '把叠成小山的图案搬进卡槽，三张一样就消掉。地形会越来越陡，你能爬到第几层？';
const SHEEP_HTML = `<section class="screen menu-screen"><div class="menu-card">`
  + `<p class="tagline">把叠成小山的图案搬进卡槽，<b>三张一样</b>就消掉。地形会越来越陡，你能爬到第几层？</p>`
  + `</div></section>`;

// ---------------------------------------------------------------------------
// 1. Exact sheep `.tagline` repro at 1000x900 and 800x997
// ---------------------------------------------------------------------------

for (const [label, vp] of [['1000x900', VP1000], ['800x997', VP800]]) {
  test(`M1441 sheep .tagline at ${label}: max-width 540 honored, wraps to 2 lines with 层？ on line 2`, () => {
    const { recOf, res, target } = layoutWithResolver(SHEEP_HTML, SHEEP_CSS, vp, (root) => findByClass(root, 'tagline'));
    assert.ok(target, '.tagline element exists');

    const rec = recOf(target);
    assert.equal(rec[STYLE_V2_WORD.MAX_WIDTH_UNIT], STYLE_V2_UNIT.px, 'max-width unit word is PX');
    assert.ok(Math.abs(readV2F32(rec, STYLE_V2_WORD.MAX_WIDTH_VALUE) - 540) <= 1e-6, 'max-width word value 540');
    assert.ok(Math.abs(readV2F32(rec, STYLE_V2_WORD.FONT_SIZE_VALUE) - 15) <= 1e-6, 'font-size 15px (700px media query inactive)');
    assert.equal(rec[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.px);
    const lh = readV2F32(rec, STYLE_V2_WORD.LINE_HEIGHT_VALUE);
    assert.ok(Math.abs(lh - 24.75) <= 0.01, `line-height 1.65 * 15 = 24.75, got ${lh}`);

    const pBox = res.nodes.get(target);
    assert.ok(pBox, '.tagline layout box exists');
    assert.ok(pBox.w <= 540 + EPS, `tagline box width ${pBox.w} must be <= 540 + ${EPS}`);
    assert.ok(Math.abs(pBox.w - 540) <= 1e-6, `tagline box width is clamped to exactly 540, got ${pBox.w}`);
    assert.ok(Math.abs(pBox.h - 2 * lh) <= 0.01, `tagline height is 2 lines (${2 * lh}), got ${pBox.h}`);

    const card = findByClass(target.parentNode, 'menu-card');
    const cardBox = res.nodes.get(card);
    const expectedX = cardBox.contentX + (cardBox.contentW - 540) / 2;
    assert.ok(Math.abs(pBox.x - expectedX) <= 0.01, `margin: 0 auto centers 540 box in card content (${expectedX}), got ${pBox.x}`);

    // Inline children: t1 (13 chars / 195px), <b>三张一样</b> (4 chars / 60px),
    // tail text split by M1404 into line 0 (18 chars / 270px) + line 1 (层？ / 30px).
    const [t1, b, tail] = target.childNodes;
    assert.equal(b.childNodes[0].textContent, '三张一样');
    const t1Box = res.nodes.get(t1);
    const bTextBox = res.nodes.get(b.childNodes[0]);
    const tailBox = res.nodes.get(tail);
    assert.ok(t1Box && bTextBox && tailBox);

    assert.equal(t1Box.lines.length, 1);
    assert.equal(bTextBox.lines.length, 1);
    assert.equal(tailBox.lines.length, 2, 'tail text node settles on 2 line frames');
    assert.ok(Math.abs(t1Box.lines[0].w - 195) <= 1e-6);
    assert.ok(Math.abs(bTextBox.lines[0].w - 60) <= 1e-6);
    assert.ok(Math.abs(tailBox.lines[0].w - 270) <= 1e-6, `tail line 0 width 270, got ${tailBox.lines[0].w}`);
    assert.ok(Math.abs(tailBox.lines[1].w - 30) <= 1e-6, `tail line 1 width 30, got ${tailBox.lines[1].w}`);

    // Row 0 holds t1 + b + tail line 0 centered in 540: (540 - 525)/2 = 7.5.
    const row0X = pBox.x + (540 - 525) / 2;
    assert.ok(Math.abs(t1Box.x - row0X) <= 0.01, `row0 starts at ${row0X}, got ${t1Box.x}`);
    assert.ok(Math.abs(bTextBox.x - (row0X + 195)) <= 0.01);
    assert.ok(Math.abs(tailBox.lines[0].x - (row0X + 195 + 60)) <= 0.01, 'tail line 0 follows <b> on row 0');
    const line1X = pBox.x + (540 - 30) / 2;
    assert.ok(Math.abs(tailBox.lines[1].x - line1X) <= 0.01, `lone 层？ line centers at ${line1X}, got ${tailBox.lines[1].x}`);
    assert.ok(Math.abs(tailBox.lines[1].y - (pBox.y + lh)) <= 0.01, 'tail line 1 on the second row');
    assert.ok(Math.abs(tailBox.lines[0].y - pBox.y) <= 0.01, 'tail line 0 on the first row');

    // Line text slices (non-enumerable `text`): line 1 does not hold the full
    // text, last line is the short remainder 层？.
    assert.equal(tailBox.lines[0].text, '就消掉。地形会越来越陡，你能爬到第几');
    assert.equal(tailBox.lines[1].text, '层？');
    assert.equal(Object.getOwnPropertyDescriptor(tailBox.lines[0], 'text').enumerable, false,
      'per-line text stays non-enumerable so box line shape assertions remain compatible');
    assert.equal(tailBox.lines[0].text.includes('层？'), false, 'line 1 must not contain 层？');
    assert.equal(tailBox.lines[1].text.slice(-1), '？');

    // Full text preserved across the two physical rows with zero drop/dup.
    const row0Text = t1.textContent + b.childNodes[0].textContent + tailBox.lines[0].text;
    const row1Text = tailBox.lines[1].text;
    assert.ok(row0Text.startsWith('把叠成小山的图案搬进卡槽，三张一样就消掉。'));
    assert.ok(row0Text.endsWith('第几'), `row 0 ends at 第几, got ...${row0Text.slice(-4)}`);
    assert.equal(row1Text, '层？');
    assert.equal(row0Text + row1Text, SHEEP_TAGLINE_TEXT, 'all 37 chars preserved in order');
    assert.equal([...row0Text + row1Text].length, 37);

    // Every settled line frame lies inside the tagline max-width box.
    const boxes = [t1Box, bTextBox, tailBox];
    for (const box of boxes) {
      for (const line of box.lines) {
        assert.ok(line.x >= pBox.x - 0.01, `line x ${line.x} >= tagline left ${pBox.x}`);
        assert.ok(line.x + line.w <= pBox.x + pBox.w + 0.01, `line right ${line.x + line.w} <= tagline right ${pBox.x + pBox.w}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Grid item max-width (justify-items: center) with long CJK text
// ---------------------------------------------------------------------------

const CJK30 = '一二三四五六七八九十'.repeat(3); // 30 chars * 15px = 450px
const LONG_CJK_DECLS = 'max-width: 200px; font-size: 15px; line-height: 24.75px;';
const LONG_CJK_CSS = `.item { ${LONG_CJK_DECLS} }`;

test('M1441 grid justify-items:center item max-width:200px clamps to 200px and wraps 30 CJK chars into >=3 lines', () => {
  const html = `<div class="grid"><div class="item">${CJK30}</div></div>`;
  const css = `
    * { box-sizing: border-box; }
    .grid { display: grid; width: 600px; grid-template-columns: 1fr; justify-items: center; }
    ${LONG_CJK_CSS}
  `;
  const { res, target } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'item'));
  const item = res.nodes.get(target);
  assert.ok(item);
  assert.ok(item.w <= 200 + EPS, `grid item width ${item.w} must be <= 200`);
  assert.ok(Math.abs(item.w - 200) <= 1e-6, `grid item clamped to 200, got ${item.w}`);
  assert.ok(Math.abs(item.x - 200) <= 0.01, 'justify-items:center centers the 200px item in the 600px grid');
  const textBox = res.nodes.get(target.childNodes[0]);
  assert.ok(textBox.lines.length >= 3, `30 chars at 15px in 200px wrap into >=3 lines, got ${textBox.lines.length}`);
  for (const line of textBox.lines) assert.ok(line.w <= 200 + 0.01, `wrapped line width ${line.w} <= 200`);
  assert.ok(Math.abs(item.h - textBox.lines.length * 24.75) <= 0.01);
  const rowSpan = textBox.lines[textBox.lines.length - 1].y + textBox.lines[textBox.lines.length - 1].h - textBox.lines[0].y;
  assert.ok(Math.abs(rowSpan - textBox.lines.length * 24.75) <= 0.01, 'wrapped lines stack one line-height apart');
});

// ---------------------------------------------------------------------------
// 3. Flex row (justify-content: center) and inline-block max-width clamp
// ---------------------------------------------------------------------------

test('M1441 flex row justify-content:center item max-width:200px clamps to 200px and wraps text', () => {
  const html = `<div class="flex"><div class="item">${CJK30}</div></div>`;
  const css = `
    * { box-sizing: border-box; }
    .flex { display: flex; width: 600px; justify-content: center; }
    ${LONG_CJK_CSS}
  `;
  const { res, target } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'item'));
  const item = res.nodes.get(target);
  assert.ok(item.w <= 200 + EPS);
  assert.ok(Math.abs(item.w - 200) <= 1e-6, `flex item clamped to 200, got ${item.w}`);
  assert.ok(Math.abs(item.x - 200) <= 0.01, 'centered item x=200 in 600px flex row');
  const textBox = res.nodes.get(target.childNodes[0]);
  assert.ok(textBox.lines.length >= 3, `flex item text wraps into >=3 lines, got ${textBox.lines.length}`);
  for (const line of textBox.lines) assert.ok(line.w <= 200 + 0.01);
});

test('M1441 inline-block max-width:200px clamps shrink-to-fit width to 200px and wraps text', () => {
  const html = `<div class="root"><span class="ib">${CJK30}</span></div>`;
  const css = `
    * { box-sizing: border-box; }
    .root { width: 600px; }
    .ib { display: inline-block; ${LONG_CJK_DECLS}
  `;
  const { res, target } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'ib'));
  const ib = res.nodes.get(target);
  assert.ok(ib.w <= 200 + EPS);
  assert.ok(Math.abs(ib.w - 200) <= 1e-6, `inline-block clamped to 200, got ${ib.w}`);
  const textBox = res.nodes.get(target.childNodes[0]);
  assert.ok(textBox.lines.length >= 3, `inline-block text wraps into >=3 lines, got ${textBox.lines.length}`);
  for (const line of textBox.lines) assert.ok(line.w <= 200 + 0.01);
});

// ---------------------------------------------------------------------------
// 4. width vs max-width, min-over-max, box-sizing clamp semantics
// ---------------------------------------------------------------------------

test('M1441 width:300px + max-width:200px clamps to 200; min-width:250px beats max-width:200px (250)', () => {
  const html = '<div class="root"><div class="w"></div><div class="mm"></div></div>';
  const css = `
    * { box-sizing: border-box; }
    .root { width: 600px; }
    .w { width: 300px; max-width: 200px; height: 10px; }
    .mm { width: 100px; min-width: 250px; max-width: 200px; height: 10px; }
  `;
  const { res, doc } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'w'));
  const wBox = res.nodes.get(findByClass(doc.documentElement, 'w'));
  const mmBox = res.nodes.get(findByClass(doc.documentElement, 'mm'));
  assert.equal(wBox.w, 200, 'max-width wins over a larger declared width');
  assert.equal(mmBox.w, 250, 'min-width wins over max-width per CSS min-over-max rule');
});

test('M1441 box-sizing max-width clamp: content-box adds padding+border, border-box clamps border box', () => {
  const html = '<div class="root"><div class="c"></div><div class="b"></div></div>';
  const css = `
    * { box-sizing: border-box; }
    .root { width: 600px; }
    .c {
      box-sizing: content-box; padding: 10px; border: 2px solid #000;
      width: 400px; max-width: 200px; height: 20px;
    }
    .b {
      box-sizing: border-box; padding: 10px; border: 2px solid #000;
      width: 400px; max-width: 200px; height: 20px;
    }
  `;
  const { res, doc } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'c'));
  const cBox = res.nodes.get(findByClass(doc.documentElement, 'c'));
  const bBox = res.nodes.get(findByClass(doc.documentElement, 'b'));
  assert.ok(Math.abs(cBox.w - (200 + 20 + 4)) <= 1e-6, `content-box max-width clamps content to 200 -> border box 224, got ${cBox.w}`);
  assert.ok(Math.abs(bBox.w - 200) <= 1e-6, `border-box max-width clamps border box to 200, got ${bBox.w}`);
});

// ---------------------------------------------------------------------------
// 5. max-width never forces a minimum: short text keeps its content width
// ---------------------------------------------------------------------------

test('M1441 short text with max-width:200px keeps content width (45px) in shrink-to-fit contexts', () => {
  const short = '短文本'; // 3 * 15 = 45px
  const css = `
    * { box-sizing: border-box; }
    .grid { display: grid; width: 600px; grid-template-columns: 1fr; justify-items: center; }
    .flex { display: flex; width: 600px; justify-content: center; }
    .root { width: 600px; }
    .item, .ib { max-width: 200px; font-size: 15px; line-height: 24.75px; }
    .ib { display: inline-block; }
    .blk { max-width: 200px; font-size: 15px; line-height: 24.75px; }
  `;
  const html = `<div class="grid"><div class="item">${short}</div></div>`
    + `<div class="flex"><div class="item">${short}</div></div>`
    + `<div class="root"><span class="ib">${short}</span></div>`
    + `<div class="root"><div class="blk">${short}</div></div>`;
  const { res, doc } = layoutWithResolver(html, css, VP1000, (root) => findByClass(root, 'item'));
  const gridItem = res.nodes.get(findByClass(doc.documentElement, 'item'));
  assert.ok(gridItem && Math.abs(gridItem.w - 45) <= 1e-6, `grid shrink-to-fit item stays 45px, got ${gridItem && gridItem.w}`);
  const allItems = [];
  (function walk(n) { if (!n || typeof n !== 'object') return; if (n.tagName === 'DIV' && String(n.getAttribute?.('class') || n.className || '').split(/\s+/).includes('item')) allItems.push(n); for (const c of n.childNodes || []) walk(c); }(doc.documentElement));
  assert.equal(allItems.length, 2);
  for (const it of allItems) {
    assert.ok(Math.abs(res.nodes.get(it).w - 45) <= 1e-6, 'grid/flex shrink-to-fit stays content width 45, not max-width 200');
  }
  const ib = res.nodes.get(findByClass(doc.documentElement, 'ib'));
  assert.ok(Math.abs(ib.w - 45) <= 1e-6, `inline-block stays 45px, got ${ib.w}`);
  const blk = res.nodes.get(findByClass(doc.documentElement, 'blk'));
  assert.ok(Math.abs(blk.w - 200) <= 1e-6, 'block width:auto fills the containing block clamped at max-width 200 (CSS block fill)');
});

// ---------------------------------------------------------------------------
// 6. Math-length max-width/min-width/max-height/max-height decomposed against
//    the containing block (not the viewport)
// ---------------------------------------------------------------------------

test('M1441 max-width calc/min/clamp percentages fold against containing block, not viewport', () => {
  const css = `
    * { box-sizing: border-box; }
    .p400 { width: 400px; }
    .p700 { width: 700px; }
    .box { width: 700px; height: 10px; }
    .calc100 { max-width: calc(100% - 40px); }
    .clamp50 { max-width: clamp(100px, 50%, 300px); }
    .min540 { max-width: min(540px, 100%); }
  `;
  // calc(100% - 40px) in 400px -> 360 (viewport 1000 would fold to 960)
  const a = layoutWithResolver(
    '<div class="p400"><div class="box calc100"></div></div>',
    css, VP1000, (root) => findByClass(root, 'box'),
  );
  const aBox = a.res.nodes.get(a.target);
  assert.ok(Math.abs(aBox.w - 360) <= 1e-6, `calc(100% - 40px) of 400px -> 360, got ${aBox.w}`);
  assert.equal(a.res.nodes.get(findByClass(a.doc.documentElement, 'p400')).w, 400);

  // clamp(100px, 50%, 300px): 400px -> 200, 1000px -> 300
  const b = layoutWithResolver(
    '<div class="p400"><div class="box clamp50"></div></div>',
    css, VP1000, (root) => findByClass(root, 'box'),
  );
  assert.ok(Math.abs(b.res.nodes.get(b.target).w - 200) <= 1e-6, `clamp(100px,50%,300px) of 400 -> 200, got ${b.res.nodes.get(b.target).w}`);
  const b2 = layoutWithResolver(
    '<div style="width:1000px"><div class="box clamp50"></div></div>',
    css, VP1000, (root) => findByClass(root, 'box'),
  );
  assert.ok(Math.abs(b2.res.nodes.get(b2.target).w - 300) <= 1e-6, `clamp(100px,50%,300px) of 1000 -> 300, got ${b2.res.nodes.get(b2.target).w}`);

  // min(540px, 100%): 400px parent -> 400 (not 540)
  const c = layoutWithResolver(
    '<div class="p400"><div class="box min540"></div></div>',
    css, VP1000, (root) => findByClass(root, 'box'),
  );
  assert.ok(Math.abs(c.res.nodes.get(c.target).w - 400) <= 1e-6, `min(540px,100%) of 400 -> 400, got ${c.res.nodes.get(c.target).w}`);
  // 700px parent -> 540
  const c2 = layoutWithResolver(
    '<div class="p700"><div class="box min540"></div></div>',
    css, VP1000, (root) => findByClass(root, 'box'),
  );
  assert.ok(Math.abs(c2.res.nodes.get(c2.target).w - 540) <= 1e-6, `min(540px,100%) of 700 -> 540, got ${c2.res.nodes.get(c2.target).w}`);

  const rec = c.recOf(c.target);
  assert.equal('__airMathLengths' in rec, false, 'legacy hidden math channel is gone');
  assert.equal(Object.prototype.hasOwnProperty.call(rec, '__airMathLengths'), false, 'record owns no hidden math key');
  // The kernel carries the raw constraint-math expression on the SCX1
  // computed-extras `math.maxWidth` channel (no branch table; the typed
  // decomposition is produced by createResolverLayoutHooks from this string).
  const math = c.mathOf(c.target);
  assert.equal(math.maxWidth, 'min(540px, 100%)', 'SCX1 carries the raw min() expression');
  assert.equal(rec[STYLE_V2_WORD.MAX_WIDTH_UNIT], STYLE_V2_UNIT.px, 'plain word remains PX for other readers');
  const decompCalc = a.mathOf(a.target);
  assert.equal(decompCalc.maxWidth, 'calc(100% - 40px)', 'SCX1 carries the raw calc() expression');
});

test('M1441 math max-width works on grid/flex items and min-width/max-height fold against containing block', () => {
  const item = (cls, text = '') => `<div class="wrap ${cls}">${text}</div>`;
  const css = `
    * { box-sizing: border-box; }
    .wrap400 { width: 400px; }
    .grid { display: grid; width: 400px; grid-template-columns: 1fr; justify-items: center; }
    .flex { display: flex; width: 400px; justify-content: center; }
    .item { max-width: calc(100% - 40px); font-size: 15px; line-height: 24.75px; }
    .minw { width: 100px; min-width: calc(100% - 20px); height: 10px; }
    .tall { width: 400px; height: 200px; }
    .maxh { width: 10px; height: 500px; max-height: calc(100% - 40px); }
  `;

  // Grid item: 400px track -> max-width calc(100% - 40px) = 360px, wraps
  const g = layoutWithResolver(
    `<div class="grid"><div class="item">${CJK30}</div></div>`,
    css, VP1000, (root) => findByClass(root, 'item'),
  );
  const gBox = g.res.nodes.get(g.target);
  assert.ok(Math.abs(gBox.w - 360) <= 1e-6, `grid item math max-width 360, got ${gBox.w}`);
  assert.ok(g.res.nodes.get(g.target.childNodes[0]).lines.length >= 2, '360px grid item wraps the 450px text');

  // Flex item: 400px row -> 360px
  const f = layoutWithResolver(
    `<div class="flex"><div class="item">${CJK30}</div></div>`,
    css, VP1000, (root) => findByClass(root, 'item'),
  );
  assert.ok(Math.abs(f.res.nodes.get(f.target).w - 360) <= 1e-6, `flex item math max-width 360, got ${f.res.nodes.get(f.target).w}`);

  // min-width calc(100% - 20px) in 400px parent raises 100px to 380px
  const m = layoutWithResolver(
    '<div class="wrap400"><div class="minw"></div></div>',
    css, VP1000, (root) => findByClass(root, 'minw'),
  );
  assert.ok(Math.abs(m.res.nodes.get(m.target).w - 380) <= 1e-6, `min-width calc -> 380, got ${m.res.nodes.get(m.target).w}`);

  // max-height calc(100% - 40px) in 200px-tall parent clamps 500px to 160px
  const h = layoutWithResolver(
    '<div class="tall"><div class="maxh"></div></div>',
    css, VP1000, (root) => findByClass(root, 'maxh'),
  );
  assert.ok(Math.abs(h.res.nodes.get(h.target).h - 160) <= 1e-6, `max-height calc -> 160, got ${h.res.nodes.get(h.target).h}`);

  // Plain percentage max-width continues to resolve against the containing block
  const pct = layoutWithResolver(
    '<div class="wrap400"><div class="pct"></div></div>',
    `${css}\n.pct { width: 700px; max-width: 50%; height: 10px; }`, VP1000, (root) => findByClass(root, 'pct'),
  );
  assert.ok(pct.target, 'percent max-width box found');
  assert.ok(Math.abs(pct.res.nodes.get(pct.target).w - 200) <= 1e-6, `max-width:50% of 400 -> 200, got ${pct.res.nodes.get(pct.target).w}`);
  void item;
});
