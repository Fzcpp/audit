// M852 LINEHEIGHTSTRUT: explicit px line-height on container rows without their
// own font_metrics must not be inflated by strut_fallback's synthetic 0.8em/0.2em
// split competing with real FontAsset item half-leading in inline.rs's
// max-ascent/max-descent union.
//
// DengXian-like profile (M834): ascender 1659 / descender 475 / upem 2048 at 12px
// -> natural 12.50390625, font ascent 9.720703125, line ascent 11.46875 / descent
// 4.53125 at line-height 16, while synthetic strut_fallback gives 11.6 / 4.4
// (union 11.6 + 4.53125 = 16.13125 before the fix). Chrome's line box is exact 16.
//
// Self-contained pure Node: synthetic FAF1 v2 FontAsset + committed ABI 5 wasm.
// Never reads system fonts and never skips.

import './wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const EPS = 1e-4;

const ASCII_CODE_POINTS = [];
for (let cp = 0x20; cp <= 0x7e; cp += 1) ASCII_CODE_POINTS.push(cp);

function makeDengProfileFont(overrides = {}) {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 2048,
    fontSizePx: 12,
    ascenderUnits: 1659,
    descenderUnits: 475,
    lineGapUnits: 0,
    xHeightUnits: 1062,
    faceIndex: 0,
    fontHash: 0x85200001,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints: ASCII_CODE_POINTS,
    advancesUnits: ASCII_CODE_POINTS.map((cp) => (cp === 0x20 ? 512 : 1024)),
    ...overrides,
  });
}

const FONT_BYTES = makeDengProfileFont();
const HOOK_CALLS = [];
function guardMeasure(input) {
  HOOK_CALLS.push(input?.text);
  return { width: 30, height: 14.4 };
}

function makeRecord(spec = {}) {
  const fields = {};
  if (spec.width !== undefined) fields.width = spec.width;
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.display !== undefined) fields.display = spec.display;
  if (spec.whiteSpace !== undefined) fields.whiteSpace = spec.whiteSpace;
  if (spec.lineHeight !== undefined) {
    fields.lineHeight = spec.lineHeight === 'normal' ? 'normal' : { value: spec.lineHeight, unit: 'px' };
  }
  return encodeStyleRecordV2(fields);
}

function el(spec, children = [], tag = 'DIV') {
  const record = makeRecord(spec);
  return { tag, nodeType: 1, children, childNodes: children, record, styleRecordV2: record };
}

function text(value, spec = {}) {
  const record = makeRecord(spec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

function layout(root) {
  HOOK_CALLS.length = 0;
  const engine = createRustLayout();
  try {
    const result = engine.layoutTree(root, {
      getStyleRecord: (n) => n.record || n.styleRecordV2 || null,
      viewport: { width: 200, height: 200 },
      fontAssets: [{ family: 'DengLike', bytes: FONT_BYTES }],
      measureTextRun: guardMeasure,
    });
    assert.equal(HOOK_CALLS.length, 0, 'covered FontAsset runs must come from the kernel, not JS measureTextRun');
    return result;
  } finally {
    engine.dispose();
  }
}

function approx(actual, expected, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${label}: expected ${expected} (+/-${EPS}), got ${actual}`,
  );
}

test('M852 fixture profile: natural 12.50390625, line-height 16 ascent 11.46875 / descent 4.53125', () => {
  // Ascent = 1659/2048*12 = 9.720703125, descent = 475/2048*12 = 2.783203125,
  // natural = (1659+475)/2048*12 = 12.50390625. Half-leading at lh 16:
  // (16 - 12.50390625)/2 = 1.748046875 -> line ascent 11.46875, descent 4.53125.
  assert.equal((1659 / 2048) * 12, 9.720703125);
  assert.equal((475 / 2048) * 12, 2.783203125);
  assert.equal(((1659 + 475) / 2048) * 12, 12.50390625);
  const natural = 12.50390625;
  const ascent = 9.720703125 + (16 - natural) / 2;
  const descent = 16 - ascent;
  assert.equal(ascent, 11.46875);
  assert.equal(descent, 4.53125);

  const t = text('hello', { fontSize: 12, lineHeight: 16 });
  const root = el({ width: 200, fontSize: 12, lineHeight: 16 }, [t]);
  const res = layout(root);
  const tb = res.nodes.get(t);
  assert.ok(tb && tb.lines.length === 1, 'single text line emitted');
  assert.equal(tb.lines[0].h, 16, 'text inline box height equals explicit line-height 16');
});

for (const lh of [16, 18, 20]) {
  test(`M852: div[200px, line-height:${lh}px] > text explicit px line box is exact ${lh} (no +0.13125 drift)`, () => {
    const t = text('hello', { fontSize: 12, lineHeight: lh });
    const root = el({ width: 200, fontSize: 12, lineHeight: lh }, [t]);
    const res = layout(root);
    const rb = res.nodes.get(root);
    const tb = res.nodes.get(t);
    assert.ok(rb && tb, 'root and text boxes must exist');
    assert.equal(rb.h, lh, `root height must be exact ${lh}`);
    approx(tb.h, lh, 'text row height');
    approx(tb.y, 0, 'text row y');
    assert.equal(tb.lines.length, 1);
    approx(tb.lines[0].y, 0, `line y at lh ${lh}`);
    approx(tb.lines[0].h, lh, `line h at lh ${lh}`);
  });
}

test('M852: inherited explicit line-height (text inherits 16px from container) boxes to exact 16', () => {
  const inherited = (parentStyle, overrides = {}) => ({ ...parentStyle, ...overrides });
  const rootStyle = { fontSize: 12, lineHeight: 16 };
  const childStyle = inherited(rootStyle, { lineHeight: 16 });
  const t = text('hello', childStyle);
  const root = el({ width: 200, ...rootStyle }, [t]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 16);
  approx(res.nodes.get(t).h, 16, 'inherited text row height');
  approx(res.nodes.get(t).lines[0].y, 0, 'inherited line y');
  approx(res.nodes.get(t).lines[0].h, 16, 'inherited line h');
});

test('M852: multi-line explicit line-height stacks at exact 16px steps (wrap, block siblings, hard break)', () => {
  // Soft wrap onto 2 lines inside a 40px container.
  const wrapText = text('aaaa bbbb', { fontSize: 12, lineHeight: 16 });
  const wrapRoot = el({ width: 40, fontSize: 12, lineHeight: 16 }, [wrapText]);
  const wrapRes = layout(wrapRoot);
  const wb = wrapRes.nodes.get(wrapText);
  assert.equal(wb.lines.length, 2, 'text wraps onto two lines');
  assert.equal(wrapRes.nodes.get(wrapRoot).h, 32, 'two 16px lines = 32px');
  approx(wb.lines[0].y, 0, 'wrapped line 1 y');
  approx(wb.lines[0].h, 16, 'wrapped line 1 h');
  approx(wb.lines[1].y, 16, 'wrapped line 2 y');
  approx(wb.lines[1].h, 16, 'wrapped line 2 h');

  // Two block children under an explicit line-height container: 16 + 16 (not 32.26).
  const c1 = el({ fontSize: 12, lineHeight: 16 }, [text('one', { fontSize: 12, lineHeight: 16 })]);
  const c2 = el({ fontSize: 12, lineHeight: 16 }, [text('two', { fontSize: 12, lineHeight: 16 })]);
  const stackRoot = el({ width: 200, fontSize: 12, lineHeight: 16 }, [c1, c2]);
  const stackRes = layout(stackRoot);
  assert.equal(stackRes.nodes.get(stackRoot).h, 32, 'two child rows must sum to 32');
  assert.equal(stackRes.nodes.get(c1).h, 16);
  assert.equal(stackRes.nodes.get(c2).h, 16);
  approx(stackRes.nodes.get(c2).y, 16, 'second child y = 16');

  // Hard break under white-space: pre also uses exact 16px line boxes.
  const brText = text('a\nb', { fontSize: 12, lineHeight: 16, whiteSpace: 'pre' });
  const brRoot = el({ width: 200, fontSize: 12, lineHeight: 16, whiteSpace: 'pre' }, [brText]);
  const brRes = layout(brRoot);
  assert.equal(brRes.nodes.get(brRoot).h, 32, 'pre two lines = 32');
  assert.equal(brRes.nodes.get(brText).lines.length, 2);
  approx(brRes.nodes.get(brText).lines[1].y, 16, 'pre line 2 y');
});

test('M852: line-height: normal behavior stays unchanged (natural FontAsset line height 12.50390625)', () => {
  const t = text('hello', { fontSize: 12, lineHeight: 'normal' });
  const root = el({ width: 200, fontSize: 12, lineHeight: 'normal' }, [t]);
  const res = layout(root);
  const rb = res.nodes.get(root);
  const tb = res.nodes.get(t);
  approx(tb.lines[0].h, 12.50390625, 'normal line box height = natural font line height');
  approx(tb.lines[0].y, 1.0792980194091797, 'normal first line frame y matches pre-fix base value');
  approx(rb.h, 14.40000057220459, 'normal container height stays on pre-fix root line-height');
  assert.ok(rb.h > 0 && rb.h < 16, 'normal root line-height is natural (~14.4), not inflated');
});

test('M852: non-FontAsset stub measureTextRun explicit line-height still owns line box height', () => {
  const t = text('AB', { fontSize: 20, lineHeight: 22 });
  const root = el({ width: 200, fontSize: 20, lineHeight: 22 }, [t]);
  HOOK_CALLS.length = 0;
  const engine = createRustLayout();
  try {
    const res = engine.layoutTree(root, {
      getStyleRecord: (n) => n.record || null,
      viewport: { width: 200, height: 200 },
      measureTextRun: (input) => {
        const fs = Number(input?.fontSize) || 20;
        return { width: Array.from(String(input?.text || '')).length * fs * 0.5, height: fs * 1.2 };
      },
    });
    const rb = res.nodes.get(root);
    const tb = res.nodes.get(t);
    assert.ok(tb && tb.lines.length === 1);
    assert.equal(rb.h, 22, 'stub-measured explicit 22px line-height boxes to 22px');
    approx(tb.h, 22, 'stub-measured text box height');
    approx(tb.lines[0].h, 24, 'stub-measured line frame h keeps the hook natural height (M192 contract)');
  } finally {
    engine.dispose();
  }
});
