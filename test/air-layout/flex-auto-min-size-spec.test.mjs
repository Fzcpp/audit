import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

// M1503: CSS Flexible Box Layout §4.5 Automatic Minimum Size of Flex Items.
// Every glyph measures 10px wide / 20px tall (charMeasurer), so a 16-char
// nowrap label is 160px wide and a block child of height 80 is 80px tall.
// The automatic main-axis minimum applies only when the main-axis min-size
// property is `auto`: it is the content size suggestion (min-content main
// size) clamped by a definite max main size and capped by the specified size
// suggestion (definite preferred main size — width in a row, height in a
// column; flex-basis is NOT the preferred main size). Only main-axis scroll
// containers (overflow hidden/scroll/auto, plus the CSS Overflow 3 §3.1
// computed-value pairing with a hidden/scroll/auto cross axis) keep an
// automatic minimum of zero; overflow: clip is non-scrollable and behaves
// like visible. A percentage min-size against an indefinite main axis
// resolves to 0 per CSS Sizing §5.2.1 / CSSWG #2384 rather than to auto.
// §9.7 free-space distribution starts from the unclamped flex base size, so
// grow/shrink items freeze at min/max violations and redistribute the rest.

const run = (root, options = {}) => layout(root, { measureTextRun: charMeasurer(10, 20), ...options });

function boxOf(res, node) {
  const b = res.nodes.get(node);
  assert.ok(b, 'layout box exists');
  return b;
}

function xywh(res, node) {
  const b = boxOf(res, node);
  return [b.x, b.y, b.w, b.h];
}

function nowrapItem(label, spec = {}) {
  return el({ height: 10, ...spec }, [text(label, { whiteSpace: 'nowrap' })]);
}

const SIXTEEN = 'ABCDEFGHIJKLMNOP'; // 160px nowrap

// ---------------------------------------------------------------------------
// Row flex direction (main axis = inline / width)
// ---------------------------------------------------------------------------

test('M1503 row: min-width:auto keeps both nowrap items at their 160px min-content floor', () => {
  const a = nowrapItem(SIXTEEN);
  const b = nowrapItem(SIXTEEN);
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 160, 10]);
  assert.deepEqual(xywh(res, b), [160, 0, 160, 10]);
});

test('M1503 row: flex-basis:0 does not cap the automatic minimum (width:auto => no specified size suggestion)', () => {
  const a = nowrapItem(SIXTEEN, { flexShrink: 1 });
  const b = nowrapItem(SIXTEEN, { flexShrink: 1 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getFlexBasis: () => '0px',
  });
  assert.deepEqual(xywh(res, a), [0, 0, 160, 10]);
  assert.deepEqual(xywh(res, b), [160, 0, 160, 10]);
});

test('M1503 row: flex-basis:30px does not cap the automatic minimum; width:30px does', () => {
  const a = nowrapItem(SIXTEEN, { flexShrink: 1 });
  const b = nowrapItem(SIXTEEN, { flexShrink: 1 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const resBasis = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getFlexBasis: () => '30px',
  });
  assert.deepEqual(xywh(resBasis, a), [0, 0, 160, 10]);
  assert.deepEqual(xywh(resBasis, b), [160, 0, 160, 10]);

  const c = nowrapItem(SIXTEEN, { width: 30 });
  const d = nowrapItem(SIXTEEN, { width: 30 });
  const rootWidth = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [c, d]);
  const resWidth = run(rootWidth);
  assert.deepEqual(xywh(resWidth, c), [0, 0, 30, 10]);
  assert.deepEqual(xywh(resWidth, d), [30, 0, 30, 10]);
});

test('M1503 row: min-width:0 lets both items shrink to 150px shares of the 300px container', () => {
  const a = nowrapItem(SIXTEEN, { minWidth: 0 });
  const b = nowrapItem(SIXTEEN, { minWidth: 0 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 150, 10]);
  assert.deepEqual(xywh(res, b), [150, 0, 150, 10]);
});

test('M1503 row: main-axis overflow hidden/scroll/auto zeroes auto min; clip keeps content minimum', () => {
  for (const overflow of ['hidden', 'scroll', 'auto']) {
    const a = nowrapItem(SIXTEEN, { overflow });
    const b = nowrapItem(SIXTEEN, { overflow });
    const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
    const res = run(root);
    assert.deepEqual(xywh(res, a), [0, 0, 150, 10], `${overflow}: first item`);
    assert.deepEqual(xywh(res, b), [150, 0, 150, 10], `${overflow}: second item`);
  }

  // overflow: clip is not a scroll container (behaves like visible): the
  // content-based 160px minimum still floors the shrink.
  const c1 = nowrapItem(SIXTEEN, { overflow: 'clip' });
  const c2 = nowrapItem(SIXTEEN, { overflow: 'clip' });
  const clipRoot = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [c1, c2]);
  const resClip = run(clipRoot);
  assert.deepEqual(xywh(resClip, c1), [0, 0, 160, 10]);
  assert.deepEqual(xywh(resClip, c2), [160, 0, 160, 10]);
});

test('M1503 row: overflow: clip item in a 100px container keeps its 150px content minimum (direct and resolver)', () => {
  const item = el({ overflow: 'clip' }, [el({ width: 150, height: 50 })]);
  const root = el({ display: 'flex', width: 100, alignItems: 'flex-start' }, [item]);
  assert.deepEqual(xywh(run(root), item), [0, 0, 150, 50]);

  const html = '<!doctype html><html><body><div class="flex">'
    + '<div class="item" id="it"><div class="child"></div></div>'
    + '</div></body></html>';
  const css = '.flex { display: flex; width: 100px; } '
    + '.item { overflow: clip; } .child { width: 150px; height: 50px; }';
  const { res, byId } = layoutViaResolver(html, css);
  const it = byId('it');
  assert.ok(it, 'clip item node found');
  const box = boxOf(res, it);
  assertClose(box.x, 0, 0.5, 'clip item x');
  assertClose(box.y, 0, 0.5, 'clip item y');
  assertClose(box.w, 150, 0.5, 'clip item w');
  assertClose(box.h, 50, 0.5, 'clip item h');
});

test('M1503 row: cross overflow pairs visible main axis to auto unless cross is clip', () => {
  // overflow-y: hidden + overflow-x: visible => computed overflow-x is auto
  // (scroll container) => automatic minimum 0.
  const h1 = nowrapItem(SIXTEEN, { overflowY: 'hidden' });
  const h2 = nowrapItem(SIXTEEN, { overflowY: 'hidden' });
  const hiddenRoot = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [h1, h2]);
  const resHidden = run(hiddenRoot);
  assert.deepEqual(xywh(resHidden, h1), [0, 0, 150, 10]);
  assert.deepEqual(xywh(resHidden, h2), [150, 0, 150, 10]);

  // overflow-y: clip leaves overflow-x visible => content-based minimum stays.
  const c1 = nowrapItem(SIXTEEN, { overflowY: 'clip' });
  const c2 = nowrapItem(SIXTEEN, { overflowY: 'clip' });
  const clipRoot = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [c1, c2]);
  const resClip = run(clipRoot);
  assert.deepEqual(xywh(resClip, c1), [0, 0, 160, 10]);
  assert.deepEqual(xywh(resClip, c2), [160, 0, 160, 10]);
});

test('M1503 row: cross-axis hidden pairs visible main to auto; cross clip keeps visible; main clip + cross hidden becomes hidden', () => {
  const mk = (spec) => el({ ...spec }, [el({ width: 150, height: 50 })]);
  const rowOf = (item) => el({ display: 'flex', width: 100, alignItems: 'flex-start' }, [item]);

  const yClip = mk({ overflowY: 'clip' });
  assert.deepEqual(xywh(run(rowOf(yClip)), yClip), [0, 0, 150, 50], 'row overflow-y clip keeps content min');

  const yHidden = mk({ overflowY: 'hidden' });
  assert.deepEqual(xywh(run(rowOf(yHidden)), yHidden), [0, 0, 100, 50], 'row overflow-y hidden -> computed overflow-x auto');

  const bothClip = mk({ overflow: 'clip' });
  assert.deepEqual(xywh(run(rowOf(bothClip)), bothClip), [0, 0, 150, 50], 'overflow: clip shorthand is non-scrollable');

  // CSS Overflow 3 §3.1: clip computes to hidden when the other axis is
  // neither visible nor clip, so main-axis clip + cross hidden is a scroll
  // container (automatic minimum 0).
  const mainClipCrossHidden = mk({ overflowX: 'clip', overflowY: 'hidden' });
  assert.deepEqual(xywh(run(rowOf(mainClipCrossHidden)), mainClipCrossHidden), [0, 0, 100, 50]);
});

test('M1503 row: definite width below content caps auto min at width; width above content keeps min-content floor', () => {
  // Specified size suggestion 120 caps the 180px content minimum.
  const narrow = nowrapItem('ABCDEFGHIJKLMNOPQR', { width: 120 }); // 180px content
  const shrinkable = nowrapItem('ABCDEFGHIJKLMNOPQR', { minWidth: 0 }); // 180px content
  const root1 = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [narrow, shrinkable]);
  const res1 = run(root1);
  assert.deepEqual(xywh(res1, narrow), [0, 0, 120, 10]);
  assert.deepEqual(xywh(res1, shrinkable), [120, 0, 80, 10]);

  // width:180 above the 50px content does not raise the floor to 180.
  const wide = nowrapItem('ABCDE', { width: 180 }); // 50px content
  const autoItem = nowrapItem('ABCDEFGHI'); // 90px content
  const root2 = el({ display: 'flex', width: 110, alignItems: 'flex-start' }, [wide, autoItem]);
  const res2 = run(root2);
  assert.deepEqual(xywh(res2, wide), [0, 0, 50, 10]);
  assert.deepEqual(xywh(res2, autoItem), [50, 0, 90, 10]);
});

test('M1503 row: max-width clamps the automatic minimum (px and percentage)', () => {
  const capped = nowrapItem('ABCDEFGHIJKLMN', { maxWidth: 60 }); // 140px content clamped to 60
  const small = nowrapItem('AB'); // 20px content
  const root1 = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [capped, small]);
  const res1 = run(root1);
  assert.deepEqual(xywh(res1, capped), [0, 0, 60, 10]);
  assert.deepEqual(xywh(res1, small), [60, 0, 20, 10]);

  // Percentage max-width resolves against the definite 200px row container.
  const p1 = nowrapItem('ABCDEFGHIJKLMN', { maxWidth: '50%' });
  const p2 = nowrapItem('ABCDEFGHIJKLMN', { maxWidth: '50%' });
  const root2 = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [p1, p2]);
  const res2 = run(root2);
  assert.deepEqual(xywh(res2, p1), [0, 0, 100, 10]);
  assert.deepEqual(xywh(res2, p2), [100, 0, 100, 10]);
});

test('M1503 row: explicit min-width replaces the automatic minimum floor', () => {
  // Explicit 120 overrides the 160px content floor: the sibling auto item
  // keeps its full 160px min-content size while the explicit one absorbs 20px.
  const floored = nowrapItem(SIXTEEN, { minWidth: 120 });
  const autoItem = nowrapItem(SIXTEEN);
  const root1 = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [floored, autoItem]);
  const res1 = run(root1);
  assert.deepEqual(xywh(res1, floored), [0, 0, 140, 10]);
  assert.deepEqual(xywh(res1, autoItem), [140, 0, 160, 10]);

  // Explicit 200 above content expands the item; the min-width:0 sibling collapses.
  const expanded = nowrapItem('ABCDE', { minWidth: 200 });
  const zero = nowrapItem('ABCDE', { minWidth: 0 });
  const root2 = el({ display: 'flex', width: 100, alignItems: 'flex-start' }, [expanded, zero]);
  const res2 = run(root2);
  assert.deepEqual(xywh(res2, expanded), [0, 0, 200, 10]);
  assert.deepEqual(xywh(res2, zero), [200, 0, 0, 10]);
});

test('M1503 row: flex-shrink:0 keeps base size while the min-width:0 sibling absorbs overflow', () => {
  const fixed = nowrapItem(SIXTEEN, { flexShrink: 0 });
  const shrinkable = nowrapItem(SIXTEEN, { minWidth: 0 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [fixed, shrinkable]);
  const res = run(root);
  assert.deepEqual(xywh(res, fixed), [0, 0, 160, 10]);
  assert.deepEqual(xywh(res, shrinkable), [160, 0, 40, 10]);
});

test('M1503 row: wrapping text min-content is the widest word while nowrap uses the full run', () => {
  const w1 = el({ height: 10 }, [text('AB CD')]);
  const w2 = el({ height: 10 }, [text('AB CD')]);
  const wrapRoot = el({ display: 'flex', width: 30, alignItems: 'flex-start' }, [w1, w2]);
  const resWrap = run(wrapRoot);
  assert.deepEqual(xywh(resWrap, w1), [0, 0, 20, 10]);
  assert.deepEqual(xywh(resWrap, w2), [20, 0, 20, 10]);

  const n1 = el({ height: 10 }, [text('AB CD', { whiteSpace: 'nowrap' })]);
  const n2 = el({ height: 10 }, [text('AB CD', { whiteSpace: 'nowrap' })]);
  const nowrapRoot = el({ display: 'flex', width: 30, alignItems: 'flex-start' }, [n1, n2]);
  const resNowrap = run(nowrapRoot);
  assert.deepEqual(xywh(resNowrap, n1), [0, 0, 50, 10]);
  assert.deepEqual(xywh(resNowrap, n2), [50, 0, 50, 10]);
});

test('M1503 row: nested flex item min-content (50+10+50) sets the outer automatic minimum', () => {
  const c1 = el({ width: 50, height: 10 });
  const c2 = el({ width: 50, height: 10 });
  const nested = el({ display: 'flex', gapX: 10, height: 10 }, [c1, c2]); // min-content 110
  const sibling = el({ height: 10, minWidth: 0 }, [text('ABCDE', { whiteSpace: 'nowrap' })]); // 50px content
  const root = el({ display: 'flex', width: 150, alignItems: 'flex-start' }, [nested, sibling]);
  const res = run(root);
  assert.deepEqual(xywh(res, nested), [0, 0, 110, 10]);
  assert.deepEqual(xywh(res, sibling), [110, 0, 40, 10]);
});

// ---------------------------------------------------------------------------
// Column flex direction (main axis = block / height)
// ---------------------------------------------------------------------------

test('M1503 column: min-height:auto keeps 80px-content items at 80px each in a 100px container', () => {
  const a = el({ width: 50 }, [el({ height: 80 })]);
  const b = el({ width: 50 }, [el({ height: 80 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 50, 80]);
  assert.deepEqual(xywh(res, b), [0, 80, 50, 80]);
  assert.equal(boxOf(res, root).h, 100);
});

test('M1503 column: min-height:0 allows both items to shrink to 50px', () => {
  const a = el({ width: 50, minHeight: 0 }, [el({ height: 80 })]);
  const b = el({ width: 50, minHeight: 0 }, [el({ height: 80 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 50, 50]);
  assert.deepEqual(xywh(res, b), [0, 50, 50, 50]);
});

test('M1503 column: main-axis overflow hidden/scroll/auto zeroes auto min-height; clip keeps content minimum', () => {
  const make = (spec) => el({ width: 50, ...spec }, [el({ height: 80 })]);

  for (const overflow of ['hidden', 'scroll', 'auto']) {
    const a = make({ overflow });
    const b = make({ overflow });
    const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
    const res = run(root);
    assert.deepEqual(xywh(res, a), [0, 0, 50, 50], `${overflow}: first item`);
    assert.deepEqual(xywh(res, b), [0, 50, 50, 50], `${overflow}: second item`);
  }

  // Main-axis overflow-y: clip is non-scrollable (like visible) => 80/80.
  const k1 = make({ overflowY: 'clip' });
  const k2 = make({ overflowY: 'clip' });
  const clipRoot = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [k1, k2]);
  const resClip = run(clipRoot);
  assert.deepEqual(xywh(resClip, k1), [0, 0, 50, 80]);
  assert.deepEqual(xywh(resClip, k2), [0, 80, 50, 80]);
});

test('M1503 column: cross overflow pairing follows computed overflow (hidden pairs to auto, clip keeps visible)', () => {
  const make = (spec) => el({ width: 50, ...spec }, [el({ height: 80 })]);
  const columnOf = (a, b) => el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);

  // overflow-x: hidden pairs visible overflow-y to auto => auto min-height 0.
  const p1 = make({ overflowX: 'hidden' });
  const p2 = make({ overflowX: 'hidden' });
  const resPaired = run(columnOf(p1, p2));
  assert.deepEqual(xywh(resPaired, p1), [0, 0, 50, 50]);
  assert.deepEqual(xywh(resPaired, p2), [0, 50, 50, 50]);

  // overflow-x: clip leaves overflow-y visible => content-based minimum stays.
  const q1 = make({ overflowX: 'clip' });
  const q2 = make({ overflowX: 'clip' });
  const resCrossClip = run(columnOf(q1, q2));
  assert.deepEqual(xywh(resCrossClip, q1), [0, 0, 50, 80]);
  assert.deepEqual(xywh(resCrossClip, q2), [0, 80, 50, 80]);

  // CSS Overflow 3 §3.1: main-axis clip + cross hidden computes main to
  // hidden => scroll container => auto min-height 0.
  const h1 = make({ overflowX: 'hidden', overflowY: 'clip' });
  const h2 = make({ overflowX: 'hidden', overflowY: 'clip' });
  const resMainClip = run(columnOf(h1, h2));
  assert.deepEqual(xywh(resMainClip, h1), [0, 0, 50, 50]);
  assert.deepEqual(xywh(resMainClip, h2), [0, 50, 50, 50]);
});

test('M1503 column: definite height caps auto min-height; flex-basis:0 does not', () => {
  // height:30 is the specified size suggestion => floor capped at 30.
  const h1 = el({ width: 50, height: 30 }, [el({ height: 80 })]);
  const h2 = el({ width: 50, height: 30 }, [el({ height: 80 })]);
  const heightRoot = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [h1, h2]);
  const resHeight = run(heightRoot);
  assert.deepEqual(xywh(resHeight, h1), [0, 0, 50, 30]);
  assert.deepEqual(xywh(resHeight, h2), [0, 30, 50, 30]);

  // height:auto + flex-basis:0 => no specified suggestion, floor is content 30.
  const f1 = el({ width: 50 }, [el({ height: 30 })]);
  const f2 = el({ width: 50 }, [el({ height: 30 })]);
  const basisRoot = el({ display: 'flex', flexDirection: 'column', width: 200, height: 40 }, [f1, f2]);
  const resBasis = layout(basisRoot, {
    measureTextRun: charMeasurer(10, 20),
    getFlexBasis: () => '0px',
  });
  assert.deepEqual(xywh(resBasis, f1), [0, 0, 50, 30]);
  assert.deepEqual(xywh(resBasis, f2), [0, 30, 50, 30]);
});

test('M1503 column: max-height clamps the automatic min-height', () => {
  const a = el({ width: 50, maxHeight: 60 }, [el({ height: 80 })]);
  const b = el({ width: 50 }, [el({ height: 80 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 50, 60]);
  assert.deepEqual(xywh(res, b), [0, 60, 50, 80]);
});

test('M1503 column: explicit min-height overrides the automatic content floor', () => {
  const a = el({ width: 50, minHeight: 70 }, [el({ height: 80 })]);
  const b = el({ width: 50, minHeight: 70 }, [el({ height: 80 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = run(root);
  assert.deepEqual(xywh(res, a), [0, 0, 50, 70]);
  assert.deepEqual(xywh(res, b), [0, 70, 50, 70]);
});

test('M1503 column: wrapped text min-height is two lines vs one line when nowrap', () => {
  const w1 = el({ width: 50 }, [text('ABCD EFGH')]); // wraps at 50px -> 2 lines = 40px
  const w2 = el({ width: 50 }, [text('ABCD EFGH')]);
  const wrapRoot = el({ display: 'flex', flexDirection: 'column', width: 50, height: 40 }, [w1, w2]);
  const resWrap = run(wrapRoot);
  assert.deepEqual(xywh(resWrap, w1), [0, 0, 50, 40]);
  assert.deepEqual(xywh(resWrap, w2), [0, 40, 50, 40]);

  const n1 = el({ width: 50 }, [text('ABCD EFGH', { whiteSpace: 'nowrap' })]); // single 20px line
  const n2 = el({ width: 50 }, [text('ABCD EFGH', { whiteSpace: 'nowrap' })]);
  const nowrapRoot = el({ display: 'flex', flexDirection: 'column', width: 50, height: 40 }, [n1, n2]);
  const resNowrap = run(nowrapRoot);
  assert.deepEqual(xywh(resNowrap, n1), [0, 0, 50, 20]);
  assert.deepEqual(xywh(resNowrap, n2), [0, 20, 50, 20]);
});

test('M1503 column: padding and border are included in the border-box content-size suggestion', () => {
  const a = el({ width: 50, padding: 10, border: 1 }, [el({ height: 80 })]);
  const b = el({ width: 50, padding: 10, border: 1 }, [el({ height: 80 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = run(root);
  // content-box width 50 -> border-box 72; height 80 + 2*(10 + 1) = 102.
  assert.deepEqual(xywh(res, a), [0, 0, 72, 102]);
  assert.deepEqual(xywh(res, b), [0, 102, 72, 102]);
});

test('M1503 column: percentage min-height against an indefinite main axis resolves to 0, not auto', () => {
  // Container height is auto (indefinite main axis): min-height:50% resolves
  // to 0, so it is not the `auto` keyword and no automatic minimum applies.
  const pct = el({ width: 50, minHeight: '50%' }, [el({ height: 30 })]);
  const pctRoot = el({ display: 'flex', flexDirection: 'column', width: 200 }, [pct]);
  const resPct = layout(pctRoot, {
    measureTextRun: charMeasurer(10, 20),
    getFlexBasis: () => '0px',
  });
  assert.equal(boxOf(resPct, pct).h, 0);
  assert.equal(boxOf(resPct, pctRoot).h, 0);

  // Same setup with the default min-height:auto gets the 30px content floor.
  const auto = el({ width: 50 }, [el({ height: 30 })]);
  const autoRoot = el({ display: 'flex', flexDirection: 'column', width: 200 }, [auto]);
  const resAuto = layout(autoRoot, {
    measureTextRun: charMeasurer(10, 20),
    getFlexBasis: () => '0px',
  });
  assert.equal(boxOf(resAuto, auto).h, 30);
  assert.equal(boxOf(resAuto, autoRoot).h, 30);
});

// ---------------------------------------------------------------------------
// CSS Flexbox §9.7 flexible length resolution (unclamped flex base + freeze)
// ---------------------------------------------------------------------------

test('M1503 §9.7 row: flex:1 1 0 grow uses unclamped flex base and redistributes (150/150 and 160/90)', () => {
  // 300px, basis 0, grow 1: free space is 300 (not 300 - min) => 150/150.
  const a = el({ height: 10, flexGrow: 1 }, [text('ABCDEFGHIJ', { whiteSpace: 'nowrap' })]); // auto min 100
  const b = el({ height: 10, flexGrow: 1, minWidth: 0 }, [text('ABCDEFGHIJ', { whiteSpace: 'nowrap' })]);
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res, a), [0, 0, 150, 10]);
  assert.deepEqual(xywh(res, b), [150, 0, 150, 10]);

  // 250px: first pass target 125 < 160 min -> clamp/freeze at 160, the
  // remaining 90 redistributes to the zero-min sibling.
  const c = el({ height: 10, flexGrow: 1 }, [text(SIXTEEN, { whiteSpace: 'nowrap' })]); // auto min 160
  const d = el({ height: 10, flexGrow: 1, minWidth: 0 }, [text(SIXTEEN, { whiteSpace: 'nowrap' })]);
  const root2 = el({ display: 'flex', width: 250, alignItems: 'flex-start' }, [c, d]);
  const res2 = layout(root2, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res2, c), [0, 0, 160, 10]);
  assert.deepEqual(xywh(res2, d), [160, 0, 90, 10]);
});

test('M1503 §9.7 column: flex:1 1 0 grow freezes min-height violators and redistributes (50/50 and 30/20)', () => {
  const a = el({ width: 50, flexGrow: 1 }, [el({ height: 30 })]); // auto min-height 30
  const b = el({ width: 50, flexGrow: 1, minHeight: 0 }, [el({ height: 30 })]);
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, height: 100 }, [a, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res, a), [0, 0, 50, 50]);
  assert.deepEqual(xywh(res, b), [0, 50, 50, 50]);

  const c = el({ width: 50, flexGrow: 1 }, [el({ height: 30 })]);
  const d = el({ width: 50, flexGrow: 1, minHeight: 0 }, [el({ height: 30 })]);
  const root2 = el({ display: 'flex', flexDirection: 'column', width: 200, height: 50 }, [c, d]);
  const res2 = layout(root2, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res2, c), [0, 0, 50, 30]);
  assert.deepEqual(xywh(res2, d), [0, 30, 50, 20]);
});

test('M1503 §9.7 row: width-capped auto min and explicit min-width grow from the unclamped flex base', () => {
  // width:100 + 160px content => auto min capped by preferred main size 100.
  const a = el({ width: 100, height: 10, flexGrow: 1 }, [text(SIXTEEN, { whiteSpace: 'nowrap' })]);
  const b = el({ height: 10, flexGrow: 1, minWidth: 0 }, [text(SIXTEEN, { whiteSpace: 'nowrap' })]);
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res, a), [0, 0, 150, 10]);
  assert.deepEqual(xywh(res, b), [150, 0, 150, 10]);

  const c = el({ height: 10, minWidth: 150, flexGrow: 1 }, [text('AB', { whiteSpace: 'nowrap' })]);
  const d = el({ height: 10, minWidth: 0, flexGrow: 1 }, [text('AB', { whiteSpace: 'nowrap' })]);
  const root2 = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [c, d]);
  const res2 = layout(root2, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(res2, c), [0, 0, 150, 10]);
  assert.deepEqual(xywh(res2, d), [150, 0, 150, 10]);
});

test('M1503 §9.7: fractional flex factor sum below one caps distribution', () => {
  const grow = el({ height: 10, flexGrow: 0.5 }, [text('AB', { whiteSpace: 'nowrap' })]);
  const growRoot = el({ display: 'flex', width: 400, alignItems: 'flex-start' }, [grow]);
  const resGrow = layout(growRoot, { measureTextRun: charMeasurer(10, 20), getFlexBasis: () => '0px' });
  assert.deepEqual(xywh(resGrow, grow), [0, 0, 200, 10]);

  const shrink = el({ height: 10, flexShrink: 0.5, minWidth: 0 }, [text(SIXTEEN, { whiteSpace: 'nowrap' })]);
  const shrinkRoot = el({ display: 'flex', width: 100, alignItems: 'flex-start' }, [shrink]);
  assert.deepEqual(xywh(run(shrinkRoot), shrink), [0, 0, 130, 10]);
});

// ---------------------------------------------------------------------------
// Real style resolution integration (StyleResolver + layoutTree)
// ---------------------------------------------------------------------------

const VP = { width: 800, height: 600, dpr: 1 };

function layoutViaResolver(html, cssText) {
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(parseCssTextToRules(cssText, { startOrder: 0 }).rules);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const ctx = buildLayoutCallContext({
    viewport: VP,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
    measureTextRun: ({ text: value }) => ({ width: String(value).length * 10, height: 20 }),
  }, hooks, {}, VP);
  const res = layoutTree(doc.documentElement, ctx);
  const byId = (id) => {
    let found = null;
    const walk = (node) => {
      if (!node || typeof node !== 'object' || found) return;
      try {
        if (node.getAttribute?.('id') === id) found = node;
      } catch (_attrError) {
        // Fall through to children.
      }
      for (const kid of node.childNodes || []) walk(kid);
    };
    walk(doc.documentElement);
    return found;
  };
  return { res, byId };
}

function assertClose(actual, expected, eps = 0.5, message = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message || 'assertClose'}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

test('M1503 integration row: resolved flex:1 1 0 chips keep their 160px auto minimum while min-width:0 collapses', () => {
  const html = '<!doctype html><html><body><div class="board">'
    + '<div class="chip" id="a">ABCDEFGHIJKLMNOP</div>'
    + '<div class="chip" id="b">ABCDEFGHIJKLMNOP</div>'
    + '<div class="chip zero" id="c">ABCDEFGHIJKLMNOP</div>'
    + '</div></body></html>';
  const css = [
    '* { box-sizing: border-box; }',
    '.board { display: flex; width: 300px; height: 20px; align-items: flex-start; }',
    '.chip { height: 10px; white-space: nowrap; flex: 1 1 0; }',
    '.chip.zero { min-width: 0; }',
  ].join('\n');
  const { res, byId } = layoutViaResolver(html, css);
  const a = byId('a');
  const b = byId('b');
  const c = byId('c');
  assert.ok(a && b && c, 'chip nodes found');
  const ba = boxOf(res, a);
  const bb = boxOf(res, b);
  const bc = boxOf(res, c);
  assertClose(ba.x, 0, 0.5, 'chip a x');
  assertClose(ba.w, 160, 0.5, 'chip a w');
  assertClose(bb.x, 160, 0.5, 'chip b x');
  assertClose(bb.w, 160, 0.5, 'chip b w');
  assertClose(bc.x, 320, 0.5, 'chip c x');
  assertClose(bc.w, 0, 0.5, 'chip c w');
});

test('M1503 integration column: resolved column flex items keep their 80px auto min-height', () => {
  const html = '<!doctype html><html><body><div class="col">'
    + '<div class="pane" id="p1"><div class="fill"></div></div>'
    + '<div class="pane" id="p2"><div class="fill"></div></div>'
    + '</div></body></html>';
  const css = [
    '* { box-sizing: border-box; }',
    '.col { display: flex; flex-direction: column; width: 200px; height: 100px; }',
    '.pane { width: 50px; }',
    '.fill { height: 80px; }',
  ].join('\n');
  const { res, byId } = layoutViaResolver(html, css);
  const p1 = byId('p1');
  const p2 = byId('p2');
  assert.ok(p1 && p2, 'pane nodes found');
  const b1 = boxOf(res, p1);
  const b2 = boxOf(res, p2);
  assertClose(b1.x, 0, 0.5, 'pane 1 x');
  assertClose(b1.y, 0, 0.5, 'pane 1 y');
  assertClose(b1.w, 50, 0.5, 'pane 1 w');
  assertClose(b1.h, 80, 0.5, 'pane 1 h');
  assertClose(b2.x, 0, 0.5, 'pane 2 x');
  assertClose(b2.y, 80, 0.5, 'pane 2 y');
  assertClose(b2.w, 50, 0.5, 'pane 2 w');
  assertClose(b2.h, 80, 0.5, 'pane 2 h');
});


test('M1503 integration row: resolved flex:1 1 0 two-chip grow freezes the auto-min chip and redistributes (160/140)', () => {
  const html = '<!doctype html><html><body><div class="board">'
    + '<div class="chip" id="a">ABCDEFGHIJKLMNOP</div>'
    + '<div class="chip zero" id="b">ABCDEFGHIJKLMNOP</div>'
    + '</div></body></html>';
  const css = [
    '.board { display: flex; width: 300px; height: 20px; align-items: flex-start; }',
    '.chip { height: 10px; white-space: nowrap; flex: 1 1 0; }',
    '.chip.zero { min-width: 0; }',
  ].join('\n');
  const { res, byId } = layoutViaResolver(html, css);
  const a = byId('a');
  const b = byId('b');
  assert.ok(a && b, 'chip nodes found');
  const ba = boxOf(res, a);
  const bb = boxOf(res, b);
  assertClose(ba.x, 0, 0.5, 'chip a x');
  assertClose(ba.w, 160, 0.5, 'chip a w');
  assertClose(bb.x, 160, 0.5, 'chip b x');
  assertClose(bb.w, 140, 0.5, 'chip b w');
});

test('M1503 integration row: resolved flex:1 1 0 two auto-min chips take the shrink path and both freeze at 160px', () => {
  const html = '<!doctype html><html><body><div class="board">'
    + '<div class="chip" id="a">ABCDEFGHIJKLMNOP</div>'
    + '<div class="chip" id="b">ABCDEFGHIJKLMNOP</div>'
    + '</div></body></html>';
  const css = [
    '.board { display: flex; width: 300px; height: 20px; align-items: flex-start; }',
    '.chip { height: 10px; white-space: nowrap; flex: 1 1 0; }',
  ].join('\n');
  const { res, byId } = layoutViaResolver(html, css);
  const a = byId('a');
  const b = byId('b');
  assert.ok(a && b, 'chip nodes found');
  const ba = boxOf(res, a);
  const bb = boxOf(res, b);
  assertClose(ba.x, 0, 0.5, 'chip a x');
  assertClose(ba.w, 160, 0.5, 'chip a w');
  assertClose(bb.x, 160, 0.5, 'chip b x');
  assertClose(bb.w, 160, 0.5, 'chip b w');
});

test('M1503 integration column: resolved flex:1 1 0 panes freeze auto min-height then redistribute (80/20)', () => {
  const html = '<!doctype html><html><body><div class="col">'
    + '<div class="pane" id="a"><div class="fill"></div></div>'
    + '<div class="pane zero" id="b"><div class="fill"></div></div>'
    + '</div></body></html>';
  const css = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 100px; }',
    '.pane { width: 50px; flex: 1 1 0; }',
    '.pane.zero { min-height: 0; }',
    '.fill { height: 80px; }',
  ].join('\n');
  const { res, byId } = layoutViaResolver(html, css);
  const a = byId('a');
  const b = byId('b');
  assert.ok(a && b, 'pane nodes found');
  const ba = boxOf(res, a);
  const bb = boxOf(res, b);
  assertClose(ba.x, 0, 0.5, 'pane a x');
  assertClose(ba.y, 0, 0.5, 'pane a y');
  assertClose(ba.w, 50, 0.5, 'pane a w');
  assertClose(ba.h, 80, 0.5, 'pane a h');
  assertClose(bb.x, 0, 0.5, 'pane b x');
  assertClose(bb.y, 80, 0.5, 'pane b y');
  assertClose(bb.w, 50, 0.5, 'pane b w');
  assertClose(bb.h, 20, 0.5, 'pane b h');
});


function twoPaneBoxes(html, css) {
  const { res, byId } = layoutViaResolver(html, css);
  const a = byId('a');
  const b = byId('b');
  assert.ok(a && b, 'pane nodes found');
  return { ba: boxOf(res, a), bb: boxOf(res, b) };
}

function assertPaneBoxes(ba, bb, expectedA, expectedB, label) {
  assertClose(ba.x, expectedA[0], 0.5, `${label}: pane A x`);
  assertClose(ba.y, expectedA[1], 0.5, `${label}: pane A y`);
  assertClose(ba.w, expectedA[2], 0.5, `${label}: pane A w`);
  assertClose(ba.h, expectedA[3], 0.5, `${label}: pane A h`);
  assertClose(bb.x, expectedB[0], 0.5, `${label}: pane B x`);
  assertClose(bb.y, expectedB[1], 0.5, `${label}: pane B y`);
  assertClose(bb.w, expectedB[2], 0.5, `${label}: pane B w`);
  assertClose(bb.h, expectedB[3], 0.5, `${label}: pane B h`);
}

const TWO_PANE_FILL_HTML = '<!doctype html><html><body><div class="col">'
  + '<div class="pane" id="a"><div class="fill"></div></div>'
  + '<div class="pane" id="b"><div class="fill"></div></div>'
  + '</div></body></html>';

test('M1503 integration column: math-function height min()/calc() is ignored for the content minimum but remains the specified suggestion', () => {
  const minCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: min(80px, 100%); }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const minBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, minCss);
  // H = min(80, 100% of 40) = 40, content C = 30 => min(H, C) = 30;
  // §9.7 shrink freezes A at 30 and gives B the remaining 10.
  assertPaneBoxes(minBoxes.ba, minBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'height:min()');

  const calcCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: calc(50% + 20px); }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const calcBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, calcCss);
  assertPaneBoxes(calcBoxes.ba, calcBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'height:calc()');
});

test('M1503 integration column: math-function height in a 60px container and both-auto-min 40px case freeze at 30/30', () => {
  const sixtyCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 60px; }',
    '.pane { width: 50px; height: min(80px, 100%); }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const sixtyBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, sixtyCss);
  // H = 60, C = 30 => min 30; shrink targets 30/30, no violation.
  assertPaneBoxes(sixtyBoxes.ba, sixtyBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 30], '60px container');

  const bothAutoCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: min(80px, 100%); }',
    '.fill { height: 30px; }',
  ].join('\n');
  const bothAutoBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, bothAutoCss);
  // Both panes auto min 30 in 40px: shrink targets 20 clamp to 30 both.
  assertPaneBoxes(bothAutoBoxes.ba, bothAutoBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 30], 'both auto min');
});

test('M1503 integration column: max()/clamp() height channels are suppressed; plain px height control stays 30/10', () => {
  const maxCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: max(35px, 50%); }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const maxBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, maxCss);
  // H = max(35, 20) = 35, C = 30 => min 30 => 30/10.
  assertPaneBoxes(maxBoxes.ba, maxBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'height:max()');

  const clampCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: clamp(35px, 50%, 50px); }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const clampBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, clampCss);
  assertPaneBoxes(clampBoxes.ba, clampBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'height:clamp()');

  const pxCss = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: 40px; }',
    '.pane + .pane { min-height: 0; }',
    '.fill { height: 30px; }',
  ].join('\n');
  const pxBoxes = twoPaneBoxes(TWO_PANE_FILL_HTML, pxCss);
  assertPaneBoxes(pxBoxes.ba, pxBoxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'height:40px control');
});

test('M1503 integration column: descendant math height stays active while only the item own math height is ignored', () => {
  const html = '<!doctype html><html><body><div class="col">'
    + '<div class="pane" id="a"><div class="child"></div></div>'
    + '<div class="pane" id="b"><div class="child"></div></div>'
    + '</div></body></html>';
  const css = [
    '.col { display: flex; flex-direction: column; width: 200px; height: 40px; }',
    '.pane { width: 50px; height: min(80px, 100%); }',
    '.pane + .pane { min-height: 0; }',
    '.child { height: calc(10px + 20px); }',
  ].join('\n');
  const boxes = twoPaneBoxes(html, css);
  // The pane's own math height (40) is ignored, but its child's calc()
  // height resolves to 30, so the content suggestion is still 30 -> 30/10.
  assertPaneBoxes(boxes.ba, boxes.bb, [0, 0, 50, 30], [0, 30, 50, 10], 'descendant math height');
});
