// M1242: text runs must not be emitted for `display:none` subtrees.
//
// Proven case (M1238 §2c): boxhead lobby `.plates` / `.plate.p1` /
// `.plate.p1 span` have NULL boxes in the layout map (hidden by
// `@media (max-aspect-ratio: 4/3)` `display:none` at game.css:1104), yet the
// AIR screenshot painted the plate text ("特警" + "城市封锁线上最后一名巡警。")
// over the character cards while the plate backgrounds did not paint.
//
// CSS detail: a child `<span>` inside a `display:none` parent computes its own
// `display: inline` (display is not inherited), but it has NO layout box
// because the subtree is excluded from layout. The gate must therefore be
// layout-box absence (repo layout engines never emit boxes for
// `display:none` subtrees — see air-layout js-layout: "display:none 整棵子树不产生
// LayoutBox"), not the immediate element's computed display.
//
// Normal anonymous inline text inside a visible block (whose owner box DOES
// exist) and pseudo-element `::before`/`::after` text must still emit.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';

const SECRET = '隐藏文字SECRET';
const SECRET_DIRECT = '直属隐藏DIRECT';
const VISIBLE = 'VISIBLE-OK';
const NESTED = '正常子文本';

function el(nodeId, tagName, children = [], extra = {}) {
  const node = { nodeId, tagName, nodeType: 1, childNodes: [], parentNode: null, ...extra };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function text(nodeId, textContent) {
  return { nodeId, nodeType: 3, tagName: '#TEXT', textContent, childNodes: [], parentNode: null };
}

// One provider run per text node: one glyph per code point so emission is
// visible in both `plan.items` (glyph `text` fields) and `plan.textRuns`.
function makeProvider() {
  return (node) => {
    if (!node || node.nodeType !== 3) return null;
    const txt = typeof node.textContent === 'string' ? node.textContent : '';
    if (!txt) return null;
    const chars = Array.from(txt);
    return {
      runs: [{
        text: txt,
        rect: [400, 0, Math.max(20, chars.length * 10), 20],
        glyphs: chars.map((_, i) => ({
          rect: [400 + i * 10, 0, 10, 20],
          uvs: [i / 100, 0, (i + 1) / 100, 1],
          textureRef: 3,
        })),
      }],
    };
  };
}

function emittedText(plan) {
  const itemTexts = plan.items
    .filter((item) => item.kind === RENDER_KIND.GLYPH || item.role === 'pseudo-content')
    .map((item) => (typeof item.text === 'string' ? item.text : ''));
  const runTexts = plan.textRuns.map((run) => (typeof run.text === 'string' ? run.text : ''));
  return [...itemTexts, ...runTexts].join('\u0000');
}

function assertNoSecret(plan, label) {
  const all = emittedText(plan);
  assert.ok(!all.includes(SECRET), `${label}: hidden span text must not emit (got ${JSON.stringify(all)})`);
  assert.ok(!all.includes(SECRET_DIRECT), `${label}: hidden direct text must not emit`);
  assert.ok(!all.includes('SECRET'), `${label}: no SECRET glyph text`);
  assert.ok(!all.includes('DIRECT'), `${label}: no DIRECT glyph text`);
  // No glyph item may belong to a hidden text node either.
  const glyphNodeIds = plan.items
    .filter((item) => item.kind === RENDER_KIND.GLYPH)
    .map((item) => item.nodeId);
  assert.ok(!glyphNodeIds.includes(102), `${label}: hidden span text node 102 emitted glyphs`);
  assert.ok(!glyphNodeIds.includes(103), `${label}: hidden direct text node 103 emitted glyphs`);
}

function assertVisible(plan, label) {
  const all = emittedText(plan);
  assert.ok(all.includes(VISIBLE), `${label}: visible sibling text must emit (got ${JSON.stringify(all)})`);
  assert.ok(all.includes(NESTED), `${label}: nested inline text in visible block must emit`);
}

// Layout map mirroring air-layout: the display:none subtree has NO boxes at
// all (neither the div, the inline span, nor the text nodes); visible boxes
// do. The nested visible span likewise has no own box (inline boxes are not
// in the map) but its text owner's block box exists — it must still emit.
function buildScene({ hiddenStyle, label }) {
  const hiddenSpanText = text(102, SECRET);
  const hiddenSpan = el(101, 'SPAN', [hiddenSpanText]);
  const hiddenDirectText = text(103, SECRET_DIRECT);
  const hiddenDiv = el(100, 'DIV', [hiddenDirectText, hiddenSpan]);

  const visibleText = text(111, VISIBLE);
  const visibleDiv = el(110, 'DIV', [visibleText]);

  const nestedText = text(121, NESTED);
  const nestedSpan = el(120, 'SPAN', [nestedText]);
  const nestedDiv = el(119, 'DIV', [nestedSpan]);

  const root = el(1, 'DIV', [hiddenDiv, visibleDiv, nestedDiv]);

  const styles = new Map([
    [root, {}],
    [hiddenDiv, hiddenStyle],
    [hiddenSpan, { display: 'inline' }],
    [visibleDiv, { display: 'block', color: [1, 1, 1, 1] }],
    [nestedDiv, { display: 'block', color: [1, 1, 1, 1] }],
    [nestedSpan, { display: 'inline' }],
  ]);
  const styleOf = (node) => styles.get(node) || null;

  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [visibleDiv, { x: 0, y: 40, width: 300, height: 40 }],
    [visibleText, { x: 400, y: 0, width: 200, height: 20 }],
    [nestedDiv, { x: 0, y: 100, width: 300, height: 40 }],
    [nestedText, { x: 400, y: 0, width: 200, height: 20 }],
    // hiddenDiv / hiddenSpan / hiddenSpanText / hiddenDirectText: deliberately
    // absent — display:none subtrees produce no LayoutBox.
  ]);
  const layoutOf = (node) => rects.get(node) || null;

  const plan = buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    textRunsProvider: makeProvider(),
    viewport: { width: 800, height: 600 },
  });
  return { plan, label, nodes: { root, hiddenDiv, hiddenSpan, visibleDiv, nestedDiv, nestedSpan } };
}

test('M1242: display:none subtree text (inline span + direct text) is suppressed; visible text emits', () => {
  const { plan } = buildScene({ hiddenStyle: { display: 'none' }, label: 'inline-none' });
  assertNoSecret(plan, 'inline-none');
  assertVisible(plan, 'inline-none');
  // Hidden div itself paints no box (rect absent) — sanity that the scene is wired.
  assert.ok(!plan.items.some((item) => item.nodeId === 100), 'hidden div emits no box item');
});

test('M1242: display:none via numeric DISPLAY.NONE (style-record enum) subtree text is suppressed', () => {
  // DISPLAY.NONE === 0 in the style contract; plain-style enumFrom maps 0 -> NONE.
  const { plan } = buildScene({ hiddenStyle: { display: 0 }, label: 'numeric-none' });
  assertNoSecret(plan, 'numeric-none');
  assertVisible(plan, 'numeric-none');
});

test('M1242: null-box subtree with NO display:none style (layout-only gate) still suppresses text', () => {
  // Regression pin for the CSS detail: the span computes display:inline and
  // even a missing/stale None style must not resurrect text for a subtree
  // with no layout box, while the visible nested inline (owner box exists) emits.
  const { plan } = buildScene({ hiddenStyle: { display: 'block' }, label: 'stale-style' });
  assertNoSecret(plan, 'stale-style');
  assertVisible(plan, 'stale-style');
});

test('M1242: pseudo-element text on a visible origin still emits while hidden-subtree text does not', () => {
  const hiddenSpanText = text(102, SECRET);
  const hiddenSpan = el(101, 'SPAN', [hiddenSpanText]);
  const hiddenDirectText = text(103, SECRET_DIRECT);
  const hiddenDiv = el(100, 'DIV', [hiddenDirectText, hiddenSpan]);

  const visibleText = text(111, VISIBLE);
  const visibleDiv = el(110, 'DIV', [visibleText]);

  const nestedText = text(121, NESTED);
  const nestedSpan = el(120, 'SPAN', [nestedText]);
  const nestedDiv = el(119, 'DIV', [nestedSpan]);

  const root = el(1, 'DIV', [hiddenDiv, visibleDiv, nestedDiv]);

  const styles = new Map([
    [root, {}],
    [hiddenDiv, { display: 'none' }],
    [hiddenSpan, { display: 'inline' }],
    [visibleDiv, { display: 'block', color: [1, 1, 1, 1] }],
    [nestedDiv, { display: 'block', color: [1, 1, 1, 1] }],
    [nestedSpan, { display: 'inline' }],
  ]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [visibleDiv, { x: 0, y: 40, width: 300, height: 40 }],
    [visibleText, { x: 400, y: 0, width: 200, height: 20 }],
    [nestedDiv, { x: 0, y: 100, width: 300, height: 40 }],
    [nestedText, { x: 400, y: 0, width: 200, height: 20 }],
  ]);

  const pseudoText = 'PSEUDO-OK';
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider: makeProvider(),
    viewport: { width: 800, height: 600 },
    pseudoElements: [{
      originNode: nestedDiv,
      pseudo: '::before',
      style: { color: [1, 1, 1, 1], display: 'block' },
      layoutBox: { x: 0, y: 100, width: 300, height: 40 },
      content: pseudoText,
    }],
  });

  assertNoSecret(plan, 'pseudo');
  assertVisible(plan, 'pseudo');
  const pseudoItems = plan.items.filter((item) => item.pseudo === '::before');
  assert.ok(pseudoItems.length > 0, 'pseudo-element content must still emit');
  const pseudoTextAll = pseudoItems.map((item) => item.text || '').join('');
  assert.ok(pseudoTextAll.includes(pseudoText), `pseudo text emits (got ${JSON.stringify(pseudoTextAll)})`);
});
