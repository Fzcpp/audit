// M860 BTNSHRINKUA: <button> in the v2 ABI 5 layout path must shrink-to-fit to
// its content with the Chrome UA border-box / padding 1px 6px / border 2px solid
// chrome instead of stretching to the containing block width. Ground truth from
// Chrome 159 getComputedStyle on parent width:220px + author button overrides
// {display:block; margin-top:0; margin-left:0; padding-top:0; padding-left:0;
// border-top-width:0; border-top-style:none; font-size:12px; line-height:16px}
// and 2-char (24px) content: border box 34 x 19.
//
// Self-contained pure Node: synthetic FAF1 v2 FontAsset + committed ABI 5 core.
// Never reads system fonts and never skips.
import './wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { STYLE_V2_WORD, STYLE_V2_ENUM } from '../../src/air-contracts/style-record-v2.mjs';

const VP = { width: 800, height: 600 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

// DengXian-like vertical profile at 12px with a 12px advance per covered glyph:
// 2 chars => 24px content; explicit line-height:16px stays exact 16 (M852).
const GLYPH_CODE_POINTS = [
  ...Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i),
  0x6309,
  0x94ae,
].filter((cp, i, arr) => arr.indexOf(cp) === i).sort((a, b) => a - b);

function coverageIntervals(cps) {
  const out = [];
  let start = cps[0];
  let prev = cps[0];
  for (let i = 1; i < cps.length; i += 1) {
    if (cps[i] === prev + 1) { prev = cps[i]; continue; }
    out.push({ start, end: prev });
    start = cps[i];
    prev = cps[i];
  }
  out.push({ start, end: prev });
  return out;
}

const FONT_BYTES = encodeFontAsset({
  version: 2,
  unitsPerEm: 2048,
  fontSizePx: 12,
  ascenderUnits: 1659,
  descenderUnits: 475,
  lineGapUnits: 0,
  xHeightUnits: 1062,
  faceIndex: 0,
  fontHash: 0x86000001,
  metricAlgoVersion: 1,
  shapingFlags: 0,
  codePoints: GLYPH_CODE_POINTS,
  advancesUnits: GLYPH_CODE_POINTS.map(() => 2048),
  coverageIntervals: coverageIntervals(GLYPH_CODE_POINTS),
});

const AUTHOR_BUTTON_RULES = [
  ['display', 'block'],
  ['margin-top', '0px'],
  ['margin-left', '0px'],
  ['padding-top', '0px'],
  ['padding-left', '0px'],
  ['border-top-width', '0px'],
  ['border-top-style', 'none'],
  ['font-size', '12px'],
  ['line-height', '16px'],
];

function rulesFor(authorButton = true, extra = []) {
  const rules = [
    { selector: '.wrap', declarations: { width: '220px', 'font-size': '12px', 'line-height': '16px' }, media: null, order: 0 },
  ];
  if (authorButton) {
    rules.push({ selector: 'button', declarations: Object.fromEntries(AUTHOR_BUTTON_RULES), media: null, order: 1 });
  }
  for (const [selector, declarations] of extra) {
    rules.push({ selector, declarations, media: null, order: rules.length + 1 });
  }
  return rules;
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.childNodes || []) findAll(child, pred, out);
  return out;
}

function layoutHtml(html, rules) {
  const doc = buildDocumentFromHtml(html);
  const harness = createKernelTestHarness(rules);
  harness.resolveTree(doc.documentElement, { viewport: VP });
  const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
  const hooks = createResolverLayoutHooks(view, { viewport: VP });
  const ctx = buildLayoutCallContext(
    { viewport: VP, fontAssets: [{ family: 'M860Font', bytes: FONT_BYTES }] },
    hooks, {}, VP,
  );
  const engine = createRustLayout();
  const result = engine.layoutTree(doc.documentElement, ctx);
  const buttonNodes = findAll(doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON');
  const rows = buttonNodes.map((node) => harness.getStyleRecordV2(node));
  const sideTables = harness.getStyleRecordV2SideTables();
  engine.dispose();
  harness.dispose();
  return { doc, result, rows, sideTables };
}

function approx(actual, expected, label, eps = 0.05) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

test('M860 button shrink-to-fit: author-override fuzz scenario matches Chrome 159 34x19', () => {
  const { doc, result } = layoutHtml('<body><div class="wrap"><button>按钮</button></div></body>', rulesFor(true));
  const button = findAll(doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON')[0];
  assert.ok(button, 'button element exists');
  const box = result.nodes.get(button);
  assert.ok(box, 'button box exists');
  approx(box.w, 34, 'button border-box width (24 content + 6 paddingRight + 2+2 border)', 0.05);
  approx(box.h, 19, 'button border-box height (16 line + 1 paddingBottom + 2 borderBottom)', 0.05);
  assert.ok(box.w < 200, `button must not stretch to parent 220 (got ${box.w})`);
});

test('M860 plain div with same text under display:block width:auto still fills parent 220', () => {
  const { doc, result } = layoutHtml('<body><div class="wrap"><div>按钮</div></div></body>', rulesFor(true));
  const plain = findAll(doc.documentElement, (n) => n.tagName === 'DIV' || n.tag === 'DIV')
    .filter((n) => n !== doc.documentElement && !(n.getAttribute && n.getAttribute('class')));
  const child = plain[plain.length - 1];
  assert.ok(child, 'plain div child exists');
  const box = result.nodes.get(child);
  assert.ok(box, 'plain div box exists');
  approx(box.w, 220, 'plain block div auto width fills parent', 0.05);
});

test('M860 explicit author width:120px on button stays 120 (shrink only applies to auto width)', () => {
  const rules = rulesFor(true, [['.w120', { width: '120px' }]]);
  const { doc, result } = layoutHtml('<body><div class="wrap"><button class="w120">按钮</button></div></body>', rules);
  const button = findAll(doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON')[0];
  const box = result.nodes.get(button);
  assert.ok(box, 'button box exists');
  approx(box.w, 120, 'explicit width button stays 120 under border-box', 0.05);
});

test('M860 pure UA defaults (no author button overrides): button still shrinks, computed UA style', () => {
  const { doc, rows, result } = layoutHtml('<body><div class="wrap"><button>按钮</button></div></body>', rulesFor(false));
  const button = findAll(doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON')[0];
  assert.ok(button, 'button element exists');
  const box = result.nodes.get(button);
  assert.ok(box, 'button box exists');
  // Pure UA: padding 1px 6px, border 2px solid, box-sizing border-box, display inline-block.
  approx(box.w, 40, 'pure-UA button width = 24 + 6 + 6 + 2 + 2', 0.05);
  approx(box.h, 22, 'pure-UA button height = 16 + 1 + 1 + 2 + 2', 0.05);
  assert.ok(box.w < 200, `pure-UA button must not stretch to parent 220 (got ${box.w})`);

  assert.equal(rows.length, 1, 'single button row resolved');
  const row = rows[0];
  assert.ok(row && row.length >= 128, 'button v2 style row exists');
  assert.equal(row[STYLE_V2_WORD.BOX_SIZING], STYLE_V2_ENUM.boxSizing['border-box'], 'computed box-sizing border-box');
  assert.equal(row[STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT], 1, 'border-right-width unit px');
  approx(row[STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE] !== undefined ? new Float32Array(Uint32Array.of(row[STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE]).buffer)[0] : NaN, 2, 'computed border-right-width 2px');
  approx(new Float32Array(Uint32Array.of(row[STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE]).buffer)[0], 2, 'computed border-bottom-width 2px');
  approx(new Float32Array(Uint32Array.of(row[STYLE_V2_WORD.PADDING_RIGHT_VALUE]).buffer)[0], 6, 'computed padding-right 6px');
  approx(new Float32Array(Uint32Array.of(row[STYLE_V2_WORD.PADDING_BOTTOM_VALUE]).buffer)[0], 1, 'computed padding-bottom 1px');
  assert.notEqual(row[STYLE_V2_PAINT_WORD.BORDER_STYLE], 0, 'computed border style is non-none (solid/outset family)');
  assert.equal(row[STYLE_V2_PAINT_WORD.BORDER_STYLE], 1, 'computed border style code solid');
});

test('M860 button auto width tracks content length (4 chars wider than 2 chars)', () => {
  const two = layoutHtml('<body><div class="wrap"><button>按钮</button></div></body>', rulesFor(true));
  const four = layoutHtml('<body><div class="wrap"><button>按钮按钮</button></div></body>', rulesFor(true));
  const twoBtn = findAll(two.doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON')[0];
  const fourBtn = findAll(four.doc.documentElement, (n) => n.tagName === 'BUTTON' || n.tag === 'BUTTON')[0];
  const twoBox = two.result.nodes.get(twoBtn);
  const fourBox = four.result.nodes.get(fourBtn);
  approx(twoBox.w, 34, '2-char button width', 0.05);
  approx(fourBox.w, 58, '4-char button width (48 content + 10 chrome)', 0.05);
  assert.ok(fourBox.w > twoBox.w + 20, 'button width increases with text length');
});
