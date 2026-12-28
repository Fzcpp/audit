// M1505: CSS block vertical margin collapse and inline strut / baseline layout.
//
// L1 — CSS 2.1 §8.3.1 adjacent vertical margin collapsing in layoutBlock:
// adjoining margins of in-flow block-level siblings (including empty-block
// collapse-through chains) collapse to max(positive) + min(negative) (all
// negative: the most negative margin wins; e.g. -5 and -8 collapse to -8,
// because 0 - max(|-5|, |-8|) = -8 — not -13). Inline content, clear
// (clearance) and float boundaries separate margins; flex/grid items are laid
// out by layoutFlex/layoutGrid and their margins never collapse. Parent-child
// and root margin collapse are intentionally NOT implemented (see
// LAYOUT_SPEC.marginCollapseScope); auto height still includes the last block
// child's bottom margin.
//
// L2 — CSS 2.1 §10.8.1 inline formatting context strut and baseline alignment:
// every line box starts with a zero-width strut carrying the block container's
// font-size / line-height; strutAscent = (lineHeight - fontSize)/2 + 0.8em
// (the same air-font fallback ratio as textLineBaselineOffset). Text items and
// implicit/declared-baseline atomic inlines (inline-block, inline-flex,
// inline-grid, inline-table) align their baselines to the shared line
// baseline; the line box spans maxAscent + maxDescent around it, including the
// strut and every aligned item's margin box. An inline-block's baseline is its
// last in-flow text line baseline when overflow is visible (inline-flex: first
// in-flow line); with overflow != visible or no in-flow line boxes it is the
// bottom margin edge. Explicit non-baseline values use CSS2.1 §10.8.1:
// top aligns the margin-box top to the line top; bottom aligns the margin-box
// bottom to the line bottom; middle aligns the margin-box midpoint to parent
// baseline + x-height/2 (0.5em fallback); <length>/<percentage> raise or lower
// relative to the parent baseline (em against element font-size, % against
// element line-height); sub/super use deterministic UA fallbacks (-0.2em /
// +0.34em of parent font-size); text-top/text-bottom keep the engine's text
// row top/bottom references.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layout, el, text, charMeasurer } from './helpers.mjs';
import { layoutTree, LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { resolveGamesRoot } from '../../tools/m0/paths.mjs';

// CSS2.1 §10.8.1 default metrics at fs16 (StyleRecord line-height f32 19.2):
// strut ascent = (lh-fs)/2 + 0.8*fs = 14.400000381469727, descent 4.8...;
// charMeasurer(10,20)-equivalent text line 20 at fs16 -> ascent 14.8,
// descent 5.2; middle x-height fallback 0.5em = 8.
const LH_F32 = Math.fround(19.2);
const STRUT_ASC16 = (LH_F32 - 16) / 2 + 16 * 0.8;
const STRUT_DESC16 = LH_F32 - STRUT_ASC16;
const TXT_ASC16 = (20 - 16) / 2 + 16 * 0.8;
const TXT_DESC16 = 20 - TXT_ASC16;
const X_HEIGHT16 = 16 * 0.5;

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

function assertClose(actual, expected, eps = 1e-6, message = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

function assertRect(res, node, expected, eps = 1e-6, message = '') {
  const actual = rect(res, node);
  assert.ok(actual, `${message}: missing box`);
  for (let i = 0; i < 4; i++) {
    assertClose(actual[i], expected[i], eps, `${message}[${i}]`);
  }
}

// Style-aware deterministic text measurer: line box height = style.lineHeight
// when present, width = glyph count * charW. No browser, no OS fonts.
function styledMeasurer(charW = 10, fallbackLineH = 20) {
  const fn = (input) => {
    const style = input.style && typeof input.style === 'object' ? input.style : {};
    const lh = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fallbackLineH;
    return { width: Array.from(String(input.text)).length * charW, height: lh };
  };
  fn.calls = [];
  return fn;
}

function twoLineMeasurer() {
  return (input) => {
    const style = input.style && typeof input.style === 'object' ? input.style : {};
    const lh = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    if (input.text === 'BC') {
      return {
        width: 20,
        height: lh * 2,
        lines: [
          { x: 0, y: 0, w: 20, h: lh },
          { x: 0, y: lh, w: 20, h: lh },
        ],
      };
    }
    return { width: Array.from(String(input.text)).length * 10, height: lh };
  };
}

// ---------------------------------------------------------------------------
// L1: adjacent-sibling vertical margin collapse
// ---------------------------------------------------------------------------

test('M1505 L1: LAYOUT_SPEC.marginCollapse documents the implemented subset honestly', () => {
  assert.equal(LAYOUT_SPEC.marginCollapse, 'adjacent-siblings-and-empty-block-chains');
  assert.match(LAYOUT_SPEC.marginCollapseScope, /max\(positive\)\+min\(negative\)/);
  assert.match(LAYOUT_SPEC.marginCollapseScope, /parent-child and root margin collapse not implemented/);
  assert.match(LAYOUT_SPEC.marginCollapseScope, /flex\/grid item margins never collapse/);
});

test('M1505 L1: sibling mb 20 + mt 22 collapses to a 22px gap (B.y = 32, not 52)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10], 1e-6, 'A');
  assertRect(res, b, [0, 32, 100, 10], 1e-6, 'B');
  assertRect(res, root, [0, 0, 100, 42], 1e-6, 'root');
});

test('M1505 L1: sibling mb 20 + mt -8 collapses to a 12px gap (B.y = 22)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const b = el({ height: 10, marginTop: -8 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 22, 100, 10]);
  assertRect(res, root, [0, 0, 100, 32]);
});

test('M1505 L1: both-negative mb -5 + mt -8 collapses to -8 (CSS2.1 most-negative, not -13)', () => {
  // CSS 2.1 §8.3.1: with no positive margins, 0 - max(|-5|, |-8|) = -8.
  const a = el({ height: 10, marginBottom: -5 });
  const b = el({ height: 10, marginTop: -8 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 2, 100, 10]);
  assertRect(res, root, [0, 0, 100, 12]);
});

test('M1505 L1: mb 0 + mt -12 pulls the sibling up to B.y = -2 and root height 8', () => {
  const a = el({ height: 10, marginBottom: 0 });
  const b = el({ height: 10, marginTop: -12 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, -2, 100, 10]);
  assertRect(res, root, [0, 0, 100, 8]);
});

test('M1505 L1: 3-sibling content chain collapses each adjoining pair (B.y 30, C.y 55, root h 65)', () => {
  const a = el({ height: 10, marginBottom: 10 });
  const b = el({ height: 10, marginTop: 20, marginBottom: 5 });
  const c = el({ height: 10, marginTop: 15 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 30, 100, 10]);
  assertRect(res, c, [0, 55, 100, 10]);
  assertRect(res, root, [0, 0, 100, 65]);
});

test('M1505 L1: 3-sibling chain with negative middle bottom margin (mb 10 / mb -5 + mt 20)', () => {
  const a = el({ height: 10, marginBottom: 10 });
  const b = el({ height: 10, marginBottom: -5 });
  const c = el({ height: 10, marginTop: 20 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 20, 100, 10]);
  // B bottom 30; collapse(-5, 20) = max positive 20 + min negative -5 = 15 -> C.y = 45
  assertRect(res, c, [0, 45, 100, 10]);
  assertRect(res, root, [0, 0, 100, 55]);
});

test('M1505 L1: empty middle block collapses through (mb 10 + mt 5 + mb 20 + mt 30 -> 30)', () => {
  const a = el({ height: 10, marginBottom: 10 });
  const b = el({ marginTop: 5, marginBottom: 20 });
  const c = el({ height: 10, marginTop: 30 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 20, 100, 0]);
  assertRect(res, c, [0, 40, 100, 10]);
  assertRect(res, root, [0, 0, 100, 50]);
});

test('M1505 L1: empty middle block collapse-through with mixed signs (mb 10 + mb -20 + mt 30 -> 10)', () => {
  const a = el({ height: 10, marginBottom: 10 });
  const b = el({ marginTop: 5, marginBottom: -20 });
  const c = el({ height: 10, marginTop: 30 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 20, 100, 0]);
  assertRect(res, c, [0, 30, 100, 10]);
  assertRect(res, root, [0, 0, 100, 40]);
});

test('M1505 L1: clear:both separates margins across clearance while clear:none still collapses', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const cleared = el({ height: 10, marginTop: 22 }, [], { style: { clear: 'both' } });
  const root = el({ width: 100 }, [a, cleared]);
  const res = layout(root);
  assertRect(res, cleared, [0, 52, 100, 10]);
  assertRect(res, root, [0, 0, 100, 62]);

  const a2 = el({ height: 10, marginBottom: 20 });
  const none = el({ height: 10, marginTop: 22 }, [], { style: { clear: 'none' } });
  const root2 = el({ width: 100 }, [a2, none]);
  const res2 = layout(root2);
  assertRect(res2, none, [0, 32, 100, 10]);
  assertRect(res2, root2, [0, 0, 100, 42]);
});

test('M1505 L1: float boundary never collapses margins across the float (F.y 35, B.y 74)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const floated = el({ height: 10, marginTop: 5, marginBottom: 7 }, [], { style: { float: 'left' } });
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ width: 100 }, [a, floated, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, floated, [0, 35, 100, 10]);
  assertRect(res, b, [0, 74, 100, 10]);
  assertRect(res, root, [0, 0, 100, 84]);
});

test('M1505 L1: non-empty inline run separates block sibling margins (no collapse across line box)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const t = text('x');
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ width: 100 }, [a, t, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assertRect(res, a, [0, 0, 100, 10]);
  // run top = A bottom 10 + pending mb 20 = 30; text line height 20
  assertRect(res, t, [0, 30, 10, 20]);
  // B top = line bottom 50 + mt 22 (not collapsed with A's mb)
  assertRect(res, b, [0, 72, 100, 10]);
  assertRect(res, root, [0, 0, 100, 82]);
});

test('M1505 L1: flex column item margins never collapse (b.y = 52, container h = 62)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ display: 'flex', flexDirection: 'column', width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 52, 100, 10]);
  assertRect(res, root, [0, 0, 100, 62]);
});

test('M1505 L1: flex row cross-axis item margins never collapse (b.y = 22, container h = 32)', () => {
  const a = el({ width: 30, height: 10, marginBottom: 20 });
  const b = el({ width: 30, height: 10, marginTop: 22 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 30, 10]);
  assertRect(res, b, [30, 22, 30, 10]);
  assertRect(res, root, [0, 0, 200, 32]);
});

test('M1505 L1: grid item margins never collapse (b.y = 52, container h = 62)', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const gridStyle = (n) => (n === root ? { gridTemplateColumns: '100px', gridAutoRows: 'auto' } : null);
  const res = layout(root, { getGridStyle: gridStyle });
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 52, 100, 10]);
  assertRect(res, root, [0, 0, 100, 62]);
});

test('M1505 L1: parent-child margin collapse not implemented (documented boundary; borders/padding preserved)', () => {
  const child = el({ height: 10, marginTop: 20 });
  const parent = el({ marginTop: 10 }, [child]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  // parent top margin 10 applies to the parent box; child's mt 20 stays inside
  assertRect(res, parent, [0, 10, 200, 30]);
  assertRect(res, child, [0, 30, 200, 10]);
  assertRect(res, root, [0, 0, 200, 40]);

  const child2 = el({ height: 10, marginTop: 20 });
  const parent2 = el({ marginTop: 10, paddingTop: 5, borderTop: 2 }, [child2]);
  const root2 = el({ width: 200 }, [parent2]);
  const res2 = layout(root2);
  assertRect(res2, parent2, [0, 10, 200, 37]);
  assertRect(res2, child2, [0, 37, 200, 10]);
  assertRect(res2, root2, [0, 0, 200, 47]);
});

test('M1505 L1: vertical auto margins resolve to 0 and horizontal auto margins still center', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const b = el({ width: 100, height: 10, marginTop: 'auto', marginLeft: 'auto', marginRight: 'auto' });
  const root = el({ width: 300 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 300, 10]);
  assertRect(res, b, [100, 30, 100, 10]);
  assertRect(res, root, [0, 0, 300, 40]);
});

test('M1505 L1: negative trailing margin never underflows parent height (clamped to 0)', () => {
  const a = el({ height: 10, marginBottom: -30 });
  const b = el({ height: 5 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, -20, 100, 5]);
  assertRect(res, root, [0, 0, 100, 0]);
});

test('M1505 L1: BFC root (overflow hidden/auto/scroll) empty block does not collapse through', () => {
  for (const overflow of ['hidden', 'auto', 'scroll']) {
    const a = el({ height: 10, marginBottom: 10 });
    const b = el({ marginTop: 5, marginBottom: 20, overflow });
    const c = el({ height: 10, marginTop: 30 });
    const root = el({ width: 100 }, [a, b, c]);
    const res = layout(root);
    // A/B top gap collapse(10, 5) = 10 -> b.y = 20. b establishes a BFC
    // (overflow != visible), so its own top/bottom margins do not collapse
    // through (CSS2.1 §8.3.1): cursor stays at 20, pending b.mb = 20 ->
    // c.y = 20 + collapse(20, 30) = 50; root.h = 60 (contrast visible block
    // collapse-through test above: b.y 20, c.y 40, root.h 50).
    assertRect(res, a, [0, 0, 100, 10], 1e-6, overflow);
    assertRect(res, b, [0, 20, 100, 0], 1e-6, overflow);
    assertRect(res, c, [0, 50, 100, 10], 1e-6, overflow);
    assertRect(res, root, [0, 0, 100, 60], 1e-6, overflow);
  }
});

test('M1505 L1: BFC parent keeps first child top margin inside (no collapse with children)', () => {
  for (const overflow of ['hidden', 'auto', 'scroll']) {
    const child = el({ height: 10, marginTop: 20 });
    const parent = el({ width: 200, overflow }, [child]);
    const root = el({ width: 200 }, [parent]);
    const res = layout(root);
    // CSS2.1 §8.3.1: margins of a BFC root do not collapse with its in-flow
    // children -> child stays 20px below the parent's content top and the
    // parent auto height includes it: parent.h = 20 + 10 = 30.
    assertRect(res, parent, [0, 0, 200, 30], 1e-6, overflow);
    assertRect(res, child, [0, 20, 200, 10], 1e-6, overflow);
    assertRect(res, root, [0, 0, 200, 30], 1e-6, overflow);
  }
});

test('M1505 L1: root element margins never collapse with its children', () => {
  const child = el({ height: 10, marginTop: 20 });
  const root = el({ width: 200, marginTop: 10 }, [child]);
  const res = layout(root);
  // Root margin-top 10 positions the root box at y=10 (CSS2.1 §8.3.1 root
  // margins never collapse); the child's mt 20 stays inside: child.y = 10+20
  // = 30; root auto height = 20 + 10 = 30 (bottom at 40).
  assertRect(res, root, [0, 10, 200, 30]);
  assertRect(res, child, [0, 30, 200, 10]);
});

test('M1505 L1: empty blocks with non-zero height/min-height do not collapse through', () => {
  for (const extra of [{ height: 5 }, { minHeight: 5 }]) {
    const a = el({ height: 10, marginBottom: 10 });
    const b = el({ marginTop: 5, marginBottom: 20, ...extra });
    const c = el({ height: 10, marginTop: 30 });
    const root = el({ width: 100 }, [a, b, c]);
    const res = layout(root);
    // A/B gap collapse(10,5)=10 -> b.y=20; b has height 5 (declared or
    // min-height clamped), so its top/bottom margins are separated by its box
    // and do not collapse through: cursor = 25, pending 20 -> c.y = 25 +
    // collapse(20, 30) = 55; root.h = 65.
    assertRect(res, a, [0, 0, 100, 10]);
    assertRect(res, b, [0, 20, 100, 5]);
    assertRect(res, c, [0, 55, 100, 10]);
    assertRect(res, root, [0, 0, 100, 65]);
  }
});

test('M1505 L1: empty blocks with vertical border or padding do not collapse through', () => {
  const a = el({ height: 10, marginBottom: 10 });
  const b = el({ marginTop: 5, marginBottom: 20, borderTop: 1, paddingBottom: 1 });
  const c = el({ height: 10, marginTop: 30 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  // b auto content height 0 + 1px top border + 1px bottom padding = 2px box;
  // its top/bottom margins are not adjoining across the non-zero vertical
  // border/padding: b.y=20, bottom=22, c.y = 22 + collapse(20,30) = 52;
  // root.h = 62.
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 20, 100, 2]);
  assertRect(res, c, [0, 52, 100, 10]);
  assertRect(res, root, [0, 0, 100, 62]);
});

test('M1505 L1: parent border-top/padding-top stay inside (parent-child top collapse not implemented)', () => {
  // Documented LAYOUT_SPEC.marginCollapseScope boundary: parent-first-child
  // top collapse is not implemented, so zero and non-zero border/padding both
  // keep the child mt 20 inside the parent (CSS2.1 requires non-zero
  // border-top/padding-top to block collapse; zero-border case is the known
  // divergence recorded in LAYOUT_SPEC.marginCollapseScope).
  const child0 = el({ height: 10, marginTop: 20 });
  const parent0 = el({ width: 200 }, [child0]);
  const res0 = layout(el({ width: 200 }, [parent0]));
  assertRect(res0, parent0, [0, 0, 200, 30]);
  assertRect(res0, child0, [0, 20, 200, 10]);

  const child1 = el({ height: 10, marginTop: 20 });
  const parent1 = el({ width: 200, paddingTop: 5, borderTop: 2 }, [child1]);
  const res1 = layout(el({ width: 200 }, [parent1]));
  assertRect(res1, parent1, [0, 0, 200, 37]);
  assertRect(res1, child1, [0, 27, 200, 10]);
});

test('M1505 L1: absolutely positioned box is out of flow and does not separate sibling margins', () => {
  const a = el({ height: 10, marginBottom: 20 });
  const abs = el({ position: 'absolute', width: 10, height: 10, marginTop: 22 });
  const b = el({ height: 10, marginTop: 22 });
  const root = el({ width: 100 }, [a, abs, b]);
  const res = layout(root);
  // Abs box margins do not participate in normal-flow collapsing; the in-flow
  // siblings still collapse: b.y = 10 + collapse(20, 22) = 32, root.h = 42.
  assertRect(res, a, [0, 0, 100, 10]);
  assertRect(res, b, [0, 32, 100, 10]);
  assertRect(res, root, [0, 0, 100, 42]);
});

test('M1505 L1: flex/grid containers keep child margins inside (items never collapse with container)', () => {
  const flexChild = el({ height: 10, marginTop: 20 });
  const flex = el({ display: 'flex', width: 200 }, [flexChild]);
  const flexRes = layout(el({ width: 200 }, [flex]));
  assertRect(flexRes, flex, [0, 0, 200, 30]);
  assertRect(flexRes, flexChild, [0, 20, 0, 10]);

  const gridChild = el({ height: 10, marginTop: 20 });
  const grid = el({ display: 'grid', width: 200 }, [gridChild]);
  const gridRes = layout(el({ width: 200 }, [grid]), {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: '100px', gridAutoRows: 'auto' } : null),
  });
  assertRect(gridRes, grid, [0, 0, 200, 30]);
  assertRect(gridRes, gridChild, [0, 20, 100, 10]);
});

// ---------------------------------------------------------------------------
// L2: inline strut + baseline alignment
// ---------------------------------------------------------------------------

test('M1505 L2: parent 15px/24px strut makes a 10px/16px text line a 24px line box (y 5.5)', () => {
  const t = text('x', { fontSize: 10, lineHeight: 16 });
  const root = el({ width: 200, fontSize: 15, lineHeight: 24 }, [t]);
  const res = layout(root, { measureTextRun: styledMeasurer() });
  // strutAscent = (24 - 15)/2 + 0.8*15 = 16.5; textAscent = (16 - 10)/2 + 0.8*10 = 11
  // line height = max(16.5, 11) + max(7.5, 5) = 24; text y = 16.5 - 11 = 5.5
  assertRect(res, t, [0, 5.5, 10, 16]);
  assertRect(res, root, [0, 0, 200, 24]);
});

test('M1505 L2: M1495 minimal fixture — eyebrow inline-flex in 15/24 panel (y 5.5, panel 164 -> 172)', () => {
  const eyebrowText = text('CAMPAIGN', { fontSize: 10, lineHeight: 16 });
  const eyebrow = el({ display: 'inline-flex', width: 80 }, [eyebrowText]);
  const h2 = el({ height: 42, marginTop: 16 });
  const lead = el({ height: 90 });
  const panel = el({ width: 300, fontSize: 15, lineHeight: 24 }, [eyebrow, h2, lead]);
  const res = layout(panel, { measureTextRun: styledMeasurer() });
  // inline-flex box height 16, baseline = inner text baseline 11; strut ascent 16.5,
  // descent 7.5 -> line box max(16.5, 11) + max(7.5, 5) = 24; eyebrow y = 16.5 - 11 = 5.5.
  // Layout = 24 (eyebrow line) + 16 (h2 mt) + 42 + 90 = 172 (pre-M1505 top-aligned = 164).
  assertRect(res, eyebrow, [0, 5.5, 80, 16]);
  assertRect(res, eyebrowText, [0, 5.5, 80, 16]);
  assertRect(res, h2, [0, 40, 300, 42]);
  assertRect(res, lead, [0, 82, 300, 90]);
  assertRect(res, panel, [0, 0, 300, 172]);
});

test('M1505 L2: explicit vertical-align top/bottom/middle/text-top/text-bottom use §10.8.1 formulas', () => {
  // Fixture: text 'hi' (line 20 at fs16 -> ascent 14.8, descent 5.2) + 10px
  // empty inline-block (baseline = bottom margin edge, offset 10); default
  // 16/19.2 strut ascent 14.400000381469727, descent 4.800000381469727;
  // x-height fallback 0.5em = 8.
  const middleY = (TXT_ASC16 + X_HEIGHT16 / 2) - 5; // 14.8 + 4 - 5 = 13.8
  const expected = {
    top: { y: 0, rootH: 20 }, // margin-box top aligns to line top
    bottom: { y: 10, rootH: 20 }, // margin-box bottom aligns to line bottom 20
    middle: { y: middleY, rootH: 10 + middleY }, // expands line bottom to 23.8
    'text-top': { y: 0, rootH: 20 },
    'text-bottom': { y: 10, rootH: 20 },
  };
  for (const [va, exp] of Object.entries(expected)) {
    const t = text('hi');
    const ib = el({ display: 'inline-block', width: 30, height: 10 });
    const root = el({ width: 800 }, [t, ib]);
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === ib ? va : undefined),
    });
    assertRect(res, t, [0, 0, 20, 20], 1e-6, `${va} text`);
    assertRect(res, ib, [20, exp.y, 30, 10], 1e-6, `${va} ib`);
    assertRect(res, root, [0, 0, 800, exp.rootH], 1e-6, `${va} root`);
  }
});

test('M1505 L2: vertical-align <length>/<percentage>/sub/super raise or lower relative to §10.8.1 baseline', () => {
  const baselineY = TXT_ASC16 - 10; // 4.800000000000001
  const cases = [
    ['10px', TXT_ASC16 - 10 - 10], // positive length raises by 10px -> -5.2
    ['-5px', TXT_ASC16 + 5 - 10], // negative length lowers by 5px -> 9.8
    ['2em', TXT_ASC16 - 2 * 16 - 10], // em uses element fs16 -> 32px raise = -27.2
    ['50%', TXT_ASC16 - 0.5 * LH_F32 - 10], // % uses element line-height 19.2 -> -4.8
    ['super', TXT_ASC16 - 0.34 * 16 - 10], // UA fallback +0.34em raise -> -0.64
    ['sub', TXT_ASC16 + 0.2 * 16 - 10], // UA fallback 0.2em lower -> 8
    ['garbage', baselineY], // invalid string falls back to declared baseline
  ];
  for (const [va, y] of cases) {
    const t = text('hi');
    const ib = el({ display: 'inline-block', width: 30, height: 10 });
    const root = el({ width: 800 }, [t, ib]);
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === ib ? va : undefined),
    });
    assertRect(res, ib, [20, y, 30, 10], 1e-9, String(va));
    assertRect(res, t, [0, 0, 20, 20], 1e-9, `${va} text`);
  }
});

test('M1505 L2: overflow:hidden inline-block baseline is bottom margin edge vs visible inner text baseline', () => {
  const tA = text('A', { fontSize: 15, lineHeight: 24 });
  const visText = text('B', { fontSize: 10, lineHeight: 16 });
  const vis = el({ display: 'inline-block', fontSize: 10, lineHeight: 16 }, [visText]);
  const hidText = text('B', { fontSize: 10, lineHeight: 16 });
  const hid = el({ display: 'inline-block', fontSize: 10, lineHeight: 16, marginBottom: 4, overflow: 'hidden' }, [hidText]);
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [tA, vis, hid]);
  const res = layout(root, { measureTextRun: styledMeasurer() });
  // visible baseline = inner line baseline 11; hidden baseline = bottom margin edge 16 + 4 = 20.
  // shared ascent = max(strut 16.5, text 16.5, visible 11, hidden 20) = 20;
  // descent = max(strut 7.5, text 7.5, visible 5, hidden 0) = 7.5 -> line 27.5.
  assertRect(res, tA, [0, 3.5, 10, 24]);
  assertRect(res, vis, [10, 9, 10, 16]);
  assertRect(res, visText, [10, 9, 10, 16]);
  assertRect(res, hid, [20, 0, 10, 16]);
  assertRect(res, root, [0, 0, 400, 27.5]);
});

test('M1505 L2: overflow-visible inline-block baseline uses its last inner text line baseline', () => {
  const tA = text('A', { fontSize: 15, lineHeight: 24 });
  const tB = text('BC', { fontSize: 10, lineHeight: 16 });
  const vis = el({ display: 'inline-block', fontSize: 10, lineHeight: 16 }, [tB]);
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [tA, vis]);
  const res = layout(root, { measureTextRun: twoLineMeasurer() });
  // inner box 32 (two 16px lines), last line baseline = 16 + 11 = 27; descent 5.
  // shared ascent 27, descent max(7.5, 5) = 7.5 -> line 34.5; text A y = 27 - 16.5 = 10.5.
  assertRect(res, vis, [10, 0, 20, 32]);
  assertRect(res, tB, [10, 0, 20, 32]);
  assertRect(res, tA, [0, 10.5, 10, 24]);
  assertRect(res, root, [0, 0, 400, 34.5]);
});

test('M1505 L2: overflow:hidden multi-line inline-block baseline is bottom margin edge (32 + 6 = 38)', () => {
  const tA = text('A', { fontSize: 15, lineHeight: 24 });
  const tB = text('BC', { fontSize: 10, lineHeight: 16 });
  const hid = el({ display: 'inline-block', fontSize: 10, lineHeight: 16, overflow: 'hidden', marginBottom: 6 }, [tB]);
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [tA, hid]);
  const res = layout(root, { measureTextRun: twoLineMeasurer() });
  // baseline offset = box.h 32 + mb 6 = 38; line height = 38 + 7.5 = 45.5
  assertRect(res, hid, [10, 0, 20, 32]);
  assertRect(res, tA, [0, 21.5, 10, 24]);
  assertRect(res, root, [0, 0, 400, 45.5]);
});

test('M1505 L2: tall padded inline-block expands line box by max ascent/descent without overlap', () => {
  const inner = text('X', { fontSize: 15, lineHeight: 24 });
  const tall = el({ display: 'inline-block', paddingTop: 40, paddingBottom: 10 }, [inner]);
  const tA = text('A', { fontSize: 15, lineHeight: 24 });
  const after = el({ height: 10, marginTop: 8 });
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [tall, tA, after]);
  const res = layout(root, { measureTextRun: styledMeasurer() });
  // tall box = 40 + 24 + 10 = 74; inner baseline 40 + 16.5 = 56.5, descent 17.5.
  // shared ascent 56.5, descent max(17.5, 7.5) = 17.5 -> line height 74;
  // text A y = 56.5 - 16.5 = 40; following block starts at 74 + 8 = 82.
  assertRect(res, tall, [0, 0, 10, 74]);
  assertRect(res, inner, [0, 40, 10, 24]);
  assertRect(res, tA, [10, 40, 10, 24]);
  assertRect(res, after, [0, 82, 400, 10]);
  assertRect(res, root, [0, 0, 400, 92]);
});

test('M1505 L2: tall empty inline-block (bottom-edge baseline) expands line box and keeps strut descent', () => {
  const ib = el({ display: 'inline-block', width: 30, height: 80 });
  const tA = text('A', { fontSize: 15, lineHeight: 24 });
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [ib, tA]);
  const res = layout(root, { measureTextRun: styledMeasurer() });
  // ascent = 80, descent = max(strut 7.5, text 7.5) = 7.5 -> line 87.5; text y = 80 - 16.5 = 63.5
  assertRect(res, ib, [0, 0, 30, 80]);
  assertRect(res, tA, [30, 63.5, 10, 24]);
  assertRect(res, root, [0, 0, 400, 87.5]);
});

test('M1505 L2: single small inline-block inside 15/24 parent gets the 24px strut line box (y 6.5)', () => {
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [ib]);
  const res = layout(root);
  // baseline = bottom margin edge 10; strut ascent 16.5 -> y = 16.5 - 10 = 6.5; line 24
  assertRect(res, ib, [0, 6.5, 30, 10]);
  assertRect(res, root, [0, 0, 400, 24]);
});

test('M1505 L2: nested display:inline container computes its inner strut from its own 10px/16px style', () => {
  const innerText = text('x', { fontSize: 10, lineHeight: 16 });
  const span = el({ display: 'inline', fontSize: 10, lineHeight: 16 }, [innerText]);
  const root = el({ width: 400, fontSize: 15, lineHeight: 24 }, [span]);
  const res = layout(root, { measureTextRun: styledMeasurer() });
  // inner line: strut 16/10 (ascent 11) == text ascent 11 -> box h 16, baseline 11;
  // outer line: outer strut ascent 16.5 -> span y = 16.5 - 11 = 5.5; line height 24.
  assertRect(res, span, [0, 5.5, 10, 16]);
  assertRect(res, innerText, [0, 5.5, 10, 16]);
  assertRect(res, root, [0, 0, 400, 24]);
});

test('M1505 L2: inline-block baseline selection — visible last line vs overflow hidden vs no line boxes', () => {
  // Side-by-side §10.8.1 baseline rules in one parent 15/24 line (strut ascent
  // 16.5, descent 7.5) with parent text 'A' (fs15/lh24 -> ascent 16.5):
  // - vis (visible, one 16px inner line at fs10): baseline = last line
  //   baseline (16-10)/2 + 0.8*10 = 11;
  // - vis2 (visible, two 16px inner lines): baseline = LAST line baseline
  //   16 + 11 = 27 (not bottom margin edge 32);
  // - hid (overflow hidden, one 16px inner line, mb 4): baseline = bottom
  //   margin edge 16 + 4 = 20 (inner line baseline ignored);
  // - empty (visible, no in-flow line boxes, h 10): baseline = bottom margin
  //   edge 10.
  // Shared ascent = max(16.5, 11, 27, 20, 10) = 27; max descent =
  // max(7.5, 5, 5, 0, 0) = 7.5 -> line 34.5; aligned y = 27 - baselineOffset:
  // A 10.5, vis 16, vis2 0, hid 7, empty 17.
  const parentText = text('A', { fontSize: 15, lineHeight: 24 });
  const visText = text('B', { fontSize: 10, lineHeight: 16 });
  const vis = el({ display: 'inline-block', fontSize: 10, lineHeight: 16 }, [visText]);
  const vis2Text = text('BC', { fontSize: 10, lineHeight: 16 });
  const vis2 = el({ display: 'inline-block', fontSize: 10, lineHeight: 16 }, [vis2Text]);
  const hidText = text('B', { fontSize: 10, lineHeight: 16 });
  const hid = el({ display: 'inline-block', fontSize: 10, lineHeight: 16, marginBottom: 4, overflow: 'hidden' }, [hidText]);
  const empty = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 600, fontSize: 15, lineHeight: 24 }, [parentText, vis, vis2, hid, empty]);
  const res = layout(root, { measureTextRun: twoLineMeasurer() });
  assertRect(res, parentText, [0, 10.5, 10, 24], 1e-6, 'parent text');
  assertRect(res, vis, [10, 16, 10, 16], 1e-6, 'visible single-line');
  assertRect(res, vis2, [20, 0, 20, 32], 1e-6, 'visible two-line');
  assertRect(res, hid, [40, 7, 10, 16], 1e-6, 'overflow hidden');
  assertRect(res, empty, [50, 17, 30, 10], 1e-6, 'empty inline-block');
  assertRect(res, root, [0, 0, 600, 34.5], 1e-6, 'root');
});

// ---------------------------------------------------------------------------
// End-to-end: real brick-breaker level-select `.panel` CSS
// ---------------------------------------------------------------------------

// Verbatim layout-relevant subset of games/brick-breaker/site/styles.css used
// when the games checkout is not available (standalone audit CI). Produces the
// same geometry as the full real stylesheet for this fixture.
const BRICK_FALLBACK_CSS = `
:root {
  --line: rgba(190, 220, 240, .13);
  --line-strong: rgba(190, 220, 240, .26);
  --text: #edf5fa;
  --muted: #8fa3b5;
  --dim: #5d6f81;
  --accent: #ffb03a;
  --radius: 18px;
  --font-ui: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  --font-display: "Bahnschrift", "DIN Alternate", "Arial Black", "Microsoft YaHei", sans-serif;
  --font-mono: "Cascadia Code", "SFMono-Regular", Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  color: var(--text);
  font-family: var(--font-ui);
  font-size: 15px;
  line-height: 1.6;
  overflow: hidden;
}
button, input { font: inherit; }
button { color: inherit; }
.screen {
  position: absolute;
  z-index: 20;
  inset: 0;
  display: flex;
  justify-content: center;
  padding: clamp(18px, 4vw, 56px);
  overflow-y: auto;
}
.screen-center { align-items: center; }
.link-btn {
  padding: 0;
  border: 0;
  background: none;
  color: var(--muted);
  font-size: 11px;
  text-decoration: none;
  cursor: pointer;
}
.panel {
  position: relative;
  width: min(100%, 520px);
  margin: auto;
  padding: clamp(26px, 4.5vw, 46px);
  border: 1px solid var(--line-strong);
  border-radius: calc(var(--radius) + 6px);
}
.panel-wide { width: min(100%, 880px); }
.panel h2 {
  margin: 0 0 8px;
  font-family: var(--font-display);
  font-size: clamp(30px, 4vw, 46px);
  line-height: 1.05;
  letter-spacing: -.03em;
}
.panel-lead { margin: 0 0 20px; color: var(--muted); font-size: 13px; line-height: 1.8; }
.panel-actions { display: flex; flex-direction: column; gap: 9px; margin-top: 22px; }
.panel-actions-row { flex-direction: row; flex-wrap: wrap; align-items: center; }
.panel-actions-row .btn { flex: 1 1 160px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  min-height: 44px;
  padding: 0 18px;
  border: 1px solid transparent;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 800;
  letter-spacing: .01em;
  cursor: pointer;
}
.btn-ghost {
  border-color: var(--line-strong);
  background: rgba(255, 255, 255, .03);
  color: var(--text);
}
.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  margin: 0 0 16px;
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: .18em;
  text-transform: uppercase;
}
.eyebrow i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}
.level-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin-top: 22px;
}
.level-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  min-height: 74px;
  padding: 12px 13px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: rgba(255, 255, 255, .024);
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.level-num {
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: .1em;
}
.level-name { font-size: 13px; font-weight: 700; line-height: 1.3; }
.level-stars { color: var(--dim); font-size: 10px; letter-spacing: 1px; }
`;

const BRICK_LEVEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>brick-breaker level select</title></head>
<body>
<section class="screen screen-center" id="screen-level">
  <div class="panel panel-wide">
    <p class="eyebrow"><i></i> CAMPAIGN</p>
    <h2 id="level-title">选择关卡</h2>
    <p class="panel-lead">通过一关解锁下一关。不丢命并在标准时间内通关，可以拿到三颗星。</p>
    <div class="level-grid" id="level-grid">
      <button class="level-card" type="button"><span class="level-num">01</span><span class="level-name">霓虹序曲</span><span class="level-stars">★★★</span></button>
      <button class="level-card" type="button"><span class="level-num">02</span><span class="level-name">全面过载</span><span class="level-stars">☆☆☆</span></button>
    </div>
    <div class="panel-actions panel-actions-row">
      <button class="btn btn-ghost" id="btn-back" type="button">返回标题</button>
      <button class="link-btn" id="btn-level-help" type="button">玩法与图鉴</button>
    </div>
  </div>
</section>
</body>
</html>`;

function findRealBrickCss() {
  try {
    const gamesRoot = resolveGamesRoot(null, { requiredGames: ['brick-breaker'] });
    const cssPath = path.join(gamesRoot, 'brick-breaker', 'site', 'styles.css');
    if (!fs.existsSync(cssPath)) return null;
    return fs.readFileSync(cssPath, 'utf8').replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

function brickMeasureTextRun(input) {
  const style = input.style && typeof input.style === 'object' ? input.style : {};
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 15;
  const lineHeight = Number.isFinite(style.lineHeight) && style.lineHeight > 0
    ? style.lineHeight
    : fontSize * 1.6;
  const letterSpacing = Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0;
  let width = 0;
  for (const ch of Array.from(String(input.text))) {
    if (ch === ' ') width += fontSize * 0.3;
    else if (/[\u3400-\u9fff]/.test(ch)) width += fontSize;
    else if (ch === '★' || ch === '☆') width += fontSize;
    else if (ch === '·') width += fontSize * 0.5;
    else width += fontSize * 0.55;
    width += letterSpacing;
  }
  return { width, height: lineHeight };
}

function layoutBrickPanel(cssText) {
  const viewport = { width: 1000, height: 900, dpr: 1 };
  const doc = buildDocumentFromHtml(BRICK_LEVEL_HTML);
  const resolver = new StyleResolver({});
  resolver.setRules(parseCssTextToRules(cssText, { startOrder: 0 }).rules);
  resolver.resolveTree(doc.documentElement, { viewport });
  const hooks = createResolverLayoutHooks(resolver, { viewport });
  const ctx = buildLayoutCallContext({
    viewport,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport }),
    measureTextRun: brickMeasureTextRun,
    getSideTables: () => ({ transforms: resolver._tables.transforms }),
  }, hooks, {}, viewport);
  const res = layoutTree(doc.documentElement, ctx);
  const all = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.nodeType === 1) all.push(n);
    for (const kid of n.childNodes || []) walk(kid);
  };
  walk(doc.body);
  const classesOf = (n) => (n.getAttribute?.('class') || '').split(/\s+/).filter(Boolean);
  const byClass = (cls) => all.find((n) => classesOf(n).includes(cls));
  const byTag = (tag) => all.find((n) => String(n.tagName || '').toLowerCase() === tag);
  const boxOf = (n) => {
    const b = n ? res.nodes.get(n) : null;
    assert.ok(b, `missing layout box for ${n ? n.tagName : 'node'}`);
    return b;
  };
  const panel = boxOf(byClass('panel'));
  const eyebrow = boxOf(byClass('eyebrow'));
  const h2 = boxOf(byTag('h2'));
  const lead = boxOf(byClass('panel-lead'));
  const grid = boxOf(byClass('level-grid'));
  const actions = boxOf(byClass('panel-actions'));
  return { panel, eyebrow, h2, lead, grid, actions };
}

test('M1505 end-to-end: brick-breaker real .panel collapses lead→grid gap to 22 and uses 24px strut', () => {
  const realCss = findRealBrickCss();
  const variants = realCss
    ? [['real-styles.css', realCss], ['fallback-subset', BRICK_FALLBACK_CSS]]
    : [['fallback-subset', BRICK_FALLBACK_CSS]];
  for (const [label, cssText] of variants) {
    const { panel, eyebrow, h2, lead, grid, actions } = layoutBrickPanel(cssText);

    // Panel outer geometry at 1000x900: x 60, w 880 (matches Chrome box x/w).
    assertClose(panel.x, 60, 1e-4, `${label} panel.x`);
    assertClose(panel.w, 880, 1e-4, `${label} panel.w`);

    // Eyebrow line box: inline-flex box (16px high, 16px mb) baseline-aligned
    // against the 24px parent strut. Before M1505 it was top-aligned at y=0
    // with a 32px line (16 + 16mb); now the box sits at y=5.5 and the line box
    // occupies y 0..37.5 (h2.y - panel.contentY), i.e. 24px strut + baseline
    // offset/descent including the eyebrow margin box.
    assertClose(eyebrow.y - panel.contentY, 5.5, 1e-4, `${label} eyebrow y`);
    assertClose(eyebrow.h, 16, 1e-4, `${label} eyebrow h`);
    assertClose(h2.y - panel.contentY, 37.5, 1e-4, `${label} eyebrow line box height`);
    assert.ok(h2.y - panel.contentY >= 24, `${label}: line box must be at least the 24px strut`);
    assertClose(lead.y - panel.contentY, 87.5, 1e-4, `${label} lead y`);
    assertClose(grid.y - panel.contentY, 132.9, 1e-4, `${label} grid y`);
    assertClose(actions.y - panel.contentY, 230.2, 1e-4, `${label} actions y`);

    // The signature L1 bug: .panel-lead margin-bottom 20 vs .level-grid
    // margin-top 22 used to add to 42; CSS collapsing yields 22.
    assertClose(grid.y - (lead.y + lead.h), 22, 1e-4, `${label} lead→grid gap`);
    assertClose(actions.y - (grid.y + grid.h), 22, 1e-4, `${label} grid→actions gap`);

    // Panel height before M1505 (top-aligned inline-flex, 16+16 line, and
    // uncollapsed 20+22 gap) was 380.7px; after both fixes it is 366.2px,
    // bringing the fixture within 0.8px of the real Chrome box [60,266,880,367].
    assertClose(panel.h, 366.2, 0.05, `${label} panel.h`);
    const deltaToChrome = Math.abs(panel.h - 367);
    assert.ok(deltaToChrome <= 1, `${label}: |panel.h - 367| = ${deltaToChrome} (before 13.7)`);
    assert.ok(deltaToChrome < Math.abs(380.7 - 367), `${label}: closer to Chrome than pre-M1505`);
    assertClose(panel.y, 266.9, 0.05, `${label} panel.y (Chrome y 266)`);
  }
});
