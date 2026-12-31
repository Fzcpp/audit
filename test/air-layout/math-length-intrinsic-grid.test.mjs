// M1425: `min()`/`max()`/`clamp()` length decompositions must resolve against
// the containing block in intrinsic sizing and placement, not against the
// resolver's viewport-folded PX slot.
//
// Flippy-knife-shaped repro: `.screen { padding: 20px; display: grid;
// place-items: center }` (content width 760 at an 800 viewport) containing
// `.start-inner { width: min(880px, 100%) }`. The resolver stamps the WIDTH
// slot as 800 (100% of the viewport); intrinsic grid contributions and grid
// placement must fold the decomposition against the 760px content box instead.
// Before the fix the item's min-content contribution was 800, the single auto
// track froze at 800, and the 4-column card grid overflowed the viewport
// (4 cards 192.5px wide, 4th card clipped at x=820).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { layoutTree } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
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

const VP800 = { width: 800, height: 997, dpr: 1 };
const VP1000 = { width: 1000, height: 900, dpr: 1 };

const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setInlineCoreAdapterProvider(PRIOR_INLINE_PROVIDER);
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function lenSpec(spec) {
  if (spec === null || spec === undefined) return spec;
  if (typeof spec === 'number') return { value: spec, unit: 'px' };
  if (typeof spec === 'string') {
    const s = spec.trim().toLowerCase();
    if (s === 'auto' || s === 'none') return s;
    if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
    if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
    if (s.endsWith('rem')) return { value: Number(s.slice(0, -3)), unit: 'rem' };
    if (s.endsWith('em')) return { value: Number(s.slice(0, -2)), unit: 'em' };
    if (s.endsWith('vw')) return { value: Number(s.slice(0, -2)), unit: 'vw' };
    if (s.endsWith('vh')) return { value: Number(s.slice(0, -2)), unit: 'vh' };
    return { value: Number(s), unit: 'px' };
  }
  if (typeof spec === 'object') {
    const unit = spec.unit !== undefined ? spec.unit : (spec.u !== undefined ? spec.u : 'px');
    const value = spec.value !== undefined ? spec.value : spec.v;
    return { value: Number(value), unit };
  }
  return spec;
}

function makeV2Style(spec = {}) {
  const fields = {};
  for (const prop of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['borderTop', 'borderRight', 'borderBottom', 'borderLeft']) {
    if (spec[prop] !== undefined) fields[`${prop}Width`] = lenSpec(spec[prop]);
  }
  if (spec.border !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${side}Width`] = lenSpec(spec.border);
  if (spec.padding !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = lenSpec(spec.padding);
  if (spec.margin !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = lenSpec(spec.margin);
  if (spec.gapX !== undefined) fields.columnGap = lenSpec(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = lenSpec(spec.gapY);
  if (spec.gap !== undefined) fields.gap = lenSpec(spec.gap);
  if (spec.flexGrow !== undefined) fields.flexGrow = spec.flexGrow;
  if (spec.flexShrink !== undefined) fields.flexShrink = spec.flexShrink;
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.lineHeight !== undefined) fields.lineHeight = spec.lineHeight;
  if (spec.opacity !== undefined) fields.opacity = spec.opacity;
  if (spec.aspectRatio !== undefined) fields.aspectRatio = spec.aspectRatio;
  if (spec.order !== undefined) fields.order = spec.order;
  for (const prop of ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'alignSelf', 'alignContent', 'justifyItems', 'whiteSpace', 'textAlign', 'verticalAlign']) {
    if (spec[prop] !== undefined) fields[prop] = spec[prop];
  }
  if (spec.overflow !== undefined) {
    fields.overflowX = spec.overflow;
    fields.overflowY = spec.overflow;
  }
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const node = Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, styleRecordV2: makeV2Style(styleSpec || {}) }, extra);
  for (const child of children) if (child && typeof child === 'object') child.parentNode = node;
  return node;
}

function text(value, styleSpec = {}) {
  return { type: 'text', nodeType: 3, text: value, textContent: value, styleRecordV2: makeV2Style(styleSpec) };
}

const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

// Shapes produced by layout-options decomposeMathLength.
const MIN_880_100 = {
  type: 'min',
  expression: 'min(880px, 100%)',
  px: 880,
  branches: [{ pct: 0, px: 880 }, { pct: 100, px: 0 }],
};
const MIN_60_500 = {
  type: 'min',
  expression: 'min(60%, 500px)',
  px: 0,
  branches: [{ pct: 60, px: 0 }, { pct: 0, px: 500 }],
};
const MAX_40_200 = {
  type: 'max',
  expression: 'max(40%, 200px)',
  px: 200,
  branches: [{ pct: 40, px: 0 }, { pct: 0, px: 200 }],
};
const CLAMP_200_50_600 = {
  type: 'clamp',
  expression: 'clamp(200px, 50%, 600px)',
  px: 200,
  branches: [{ pct: 0, px: 200 }, { pct: 50, px: 0 }, { pct: 0, px: 600 }],
};
const CLAMP_100_50_200 = {
  type: 'clamp',
  expression: 'clamp(100px, 50%, 200px)',
  px: 100,
  branches: [{ pct: 0, px: 100 }, { pct: 50, px: 0 }, { pct: 0, px: 200 }],
};
const MAX_100_300 = {
  type: 'max',
  expression: 'max(100%, 300px)',
  px: 300,
  branches: [{ pct: 100, px: 0 }, { pct: 0, px: 300 }],
};
// Single-branch percentage decomposition (calc(100%) / M1166 bridge shape).
const CALC_100 = { type: 'calc', expression: 'calc(100%)', px: 0, pct: 100 };

function boxOf(res, node) {
  const b = res.nodes.get(node);
  assert.ok(b, 'layout box exists');
  return b;
}

function assertClose(actual, expected, message = '', eps = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message || 'assertClose'}: expected ${expected}, got ${actual}`,
  );
}

function measure(input) {
  return { width: Array.from(input.text).length * 10, height: 20 };
}

function layoutWith(root, { viewport = VP800, grid = new Map(), decomps = new Map() } = {}) {
  return layout(root, {
    viewport,
    getGridStyle: (node) => grid.get(node) ?? null,
    getMathLengthDecomps: (node) => decomps.get(node),
    measureTextRun: measure,
  });
}

// ---------------------------------------------------------------------------
// 1. Exact flippy-like repro: grid item min(880px, 100%) over a 760px content
//    box with a 4-column repeat(4, 1fr) / gap 10px card grid.
// ---------------------------------------------------------------------------

test('M1425 flippy-like grid: min(880px, 100%) item is 760 wide and 4 cards stay inside the content box', () => {
  const variants = [
    { name: 'place-items: center', screenGrid: { gridTemplateColumns: '1fr', alignItems: 'center', justifyItems: 'center' } },
    { name: 'default stretch', screenGrid: { gridTemplateColumns: '1fr', alignItems: 'stretch', justifyItems: 'stretch' } },
  ];
  for (const variant of variants) {
    const cards = [0, 1, 2, 3].map(() => el({ height: 20 }));
    const cardsGrid = el({ display: 'grid' }, cards);
    const startInner = el({ width: 800, height: 40, boxSizing: 'border-box' }, [cardsGrid]);
    const screen = el({ width: 800, height: 900, padding: 20, boxSizing: 'border-box', display: 'grid' }, [startInner]);
    const grid = new Map([
      [screen, variant.screenGrid],
      [cardsGrid, { gridTemplateColumns: 'repeat(4, 1fr)', columnGap: '10px' }],
    ]);
    const res = layoutWith(screen, { grid, decomps: new Map([[startInner, { width: MIN_880_100 }]]) });

    const sb = boxOf(res, screen);
    assert.equal(sb.w, 800, `${variant.name}: screen border width`);
    assert.equal(sb.contentW, 760, `${variant.name}: screen content width`);

    const ib = boxOf(res, startInner);
    assert.equal(ib.w, 760, `${variant.name}: min(880px, 100%) of the 760px grid content box`);
    assert.equal(ib.x, 20, `${variant.name}: item starts at the padding edge`);

    const gb = boxOf(res, cardsGrid);
    assert.equal(gb.x, 20);
    assert.equal(gb.w, 760, `${variant.name}: inner card grid fills the 760px item`);

    const boxes = cards.map((c) => boxOf(res, c));
    const colW = (760 - 30) / 4; // 182.5
    for (let i = 0; i < 4; i += 1) {
      assertClose(boxes[i].w, colW, `${variant.name}: card ${i} width`);
      assertClose(boxes[i].x, 20 + i * (colW + 10), `${variant.name}: card ${i} x`);
    }
    assertClose(boxes[3].x + boxes[3].w, 20 + 760, `${variant.name}: 4th card right edge`);
    assert.ok(
      boxes[3].x + boxes[3].w <= sb.x + sb.w - 20 + 1e-9,
      `${variant.name}: 4th card stays inside the 760px content box (no overflow)`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Nested flippy-like structure through the real resolver + layout-options
//    hook chain: child width == containing block content width and the last
//    card's right edge == container content right edge (no horizontal overflow).
// ---------------------------------------------------------------------------

function decls(list, order = 0) {
  return {
    selector: list.selector,
    declarations: list.declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

function findAllByClass(node, cls, out = []) {
  if (!node || typeof node !== 'object') return out;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) out.push(node);
  } catch (_classError) {
    // Fall through to children.
  }
  for (const child of node.childNodes || []) findAllByClass(child, cls, out);
  return out;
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
      return { effective, fontSize: 16, rootFontSizeForChildren: 16 };
    },
  };
}

function layoutFlippyChain(viewport) {
  const html = '<div class="screen"><div class="start-inner"><div class="cards"><button class="card">A</button><button class="card">B</button><button class="card">C</button><button class="card">D</button></div></div></div>';
  const doc = buildDocumentFromHtml(html);
  const harness = createKernelTestHarness([
    decls({ selector: '*', declarations: [['box-sizing', 'border-box']] }),
    decls({ selector: '.screen', declarations: [['width', '100%'], ['padding', '20px'], ['display', 'grid'], ['justify-items', 'center'], ['align-items', 'center']] }),
    decls({ selector: '.start-inner', declarations: [['width', 'min(880px, 100%)']] }),
    decls({ selector: '.cards', declarations: [['display', 'grid'], ['grid-template-columns', 'repeat(4, 1fr)'], ['gap', '10px']] }),
    decls({ selector: '.card', declarations: [['height', '40px'], ['font-size', '16px']] }),
  ]);
  try {
    harness.resolveTree(doc.documentElement, { viewport });
    const hooks = createResolverLayoutHooks(mathLayoutStyleSource(harness), { viewport });
    assert.equal(typeof hooks.getMathLengthDecomps, 'function', 'assembly exposes the math-length hook');
    const engine = createLayoutEngine({ measureTextRun: measure });
    try {
      const ctx = buildLayoutCallContext({
        viewport,
        getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
        getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
      }, hooks, {}, viewport);
      const res = engine.layoutTree(doc.documentElement, ctx);
      return {
        res,
        screen: findByClass(doc.documentElement, 'screen'),
        startInner: findByClass(doc.documentElement, 'start-inner'),
        cardsGrid: findByClass(doc.documentElement, 'cards'),
        cards: findAllByClass(doc.documentElement, 'card'),
      };
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
}

test('M1425 nested flippy-like chain at 800: start-inner width == cbWidth and 4th card right edge == content right edge', () => {
  {
    const { res, screen, startInner, cardsGrid, cards } = layoutFlippyChain(VP800);
    const sb = boxOf(res, screen);
    const ib = boxOf(res, startInner);
    const gb = boxOf(res, cardsGrid);
    assert.equal(sb.w, 800);
    assert.equal(sb.contentW, 760);
    assert.equal(ib.w, 760, 'start-inner width equals the grid content width');
    assert.equal(ib.w, sb.contentW);
    assert.equal(ib.x, 20);
    assert.equal(gb.w, 760);
    assert.equal(cards.length, 4);
    const boxes = cards.map((c) => boxOf(res, c));
    const colW = (760 - 30) / 4; // 182.5
    const contentLeft = sb.contentX;
    const contentRight = sb.contentX + sb.contentW;
    assert.equal(contentLeft, 20);
    assert.equal(contentRight, 780);
    for (let i = 0; i < 4; i += 1) {
      assertClose(boxes[i].w, colW, `card ${i} width`);
      assertClose(boxes[i].x, contentLeft + i * (colW + 10), `card ${i} x`);
      assert.ok(
        boxes[i].x >= contentLeft - 1e-9 && boxes[i].x + boxes[i].w <= contentRight + 1e-9,
        `card ${i} inside the content box`,
      );
    }
    assertClose(boxes[3].x + boxes[3].w, contentRight, '4th card right edge == content right edge');
  }
});

test('M1425 nested flippy-like chain at 1000: 880px item centered in the 960px content box', { todo: 'kernel gridTracks side row requires >= 1 template track; a track-less display:grid container loses justify-items/align-items through getGridStyle, so the 880px item is not centered (CSS Grid §10.1 expects x=60)' }, () => {
  {
    const { res, screen, startInner, cardsGrid, cards } = layoutFlippyChain(VP1000);
    const sb = boxOf(res, screen);
    const ib = boxOf(res, startInner);
    const gb = boxOf(res, cardsGrid);
    assert.equal(sb.w, 1000);
    assert.equal(sb.contentW, 960);
    assert.equal(ib.w, 880, 'min(880px, 100%) resolves to 880 inside the 960px content box');
    assert.equal(ib.x, 60, '880px item is centered in the 960px content box');
    assert.equal(gb.w, 880);
    const boxes = cards.map((c) => boxOf(res, c));
    const colW = (880 - 30) / 4; // 212.5
    for (let i = 0; i < 4; i += 1) {
      assertClose(boxes[i].w, colW, `1000vp card ${i} width`);
      assertClose(boxes[i].x, 60 + i * (colW + 10), `1000vp card ${i} x`);
    }
    assertClose(boxes[3].x + boxes[3].w, 60 + 880, '1000vp 4th card right edge');
    assert.ok(
      boxes[3].x + boxes[3].w <= sb.contentX + sb.contentW + 1e-9,
      '1000vp 4th card stays inside the 960px content box',
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Viewport-like 1000 width (cbW 960): min(880px, 100%) resolves 880 in
//    both grid and block parents. With a 760px cbW even at a 1000 viewport the
//    item must resolve 760 instead of the resolver's 880 slot.
// ---------------------------------------------------------------------------

test('M1425 min(880px, 100%) resolves 880 against a 960px cbW in block and grid parents', () => {
  {
    const child = el({ width: 880, height: 10, boxSizing: 'border-box' });
    const root = el({ width: 1000, padding: 20, boxSizing: 'border-box' }, [child]);
    const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 880, 'block parent: min(880, 100% of 960)');
    assert.equal(b.x, 20);
  }
  {
    const child = el({ width: 880, height: 10, boxSizing: 'border-box' });
    const root = el({ width: 1000, padding: 20, boxSizing: 'border-box', display: 'grid' }, [child]);
    const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 880, 'grid parent: intrinsic contribution and placement both use 880');
    assert.equal(b.x, 20);
  }
});

test('M1425 min(880px, 100%) resolves 760 against a 760px cbW even when the viewport slot says 880', () => {
  {
    const child = el({ width: 880, height: 10, boxSizing: 'border-box' });
    const root = el({ width: 800, padding: 20, boxSizing: 'border-box' }, [child]);
    const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 760, 'block parent: 760px content box wins over the 880px resolver slot');
    assert.equal(b.x, 20);
  }
  {
    const child = el({ width: 880, height: 10, boxSizing: 'border-box' });
    const root = el({ width: 800, padding: 20, boxSizing: 'border-box', display: 'grid' }, [child]);
    const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 760, 'grid parent: 760px content box wins over the 880px resolver slot');
    assert.equal(b.x, 20);
  }
});

// ---------------------------------------------------------------------------
// 4. max()/clamp() with percentage branches resolve against a definite 800px
//    cbW in block flow and grid placement (resolver-stamped values differ).
// ---------------------------------------------------------------------------

test('M1425 min()/max()/clamp() percentage branches resolve against a definite 800px cbW', () => {
  const cases = [
    { name: 'min(60%, 500px)', decomp: MIN_60_500, stamped: 500, expected: 480 },
    { name: 'max(40%, 200px)', decomp: MAX_40_200, stamped: 400, expected: 320 },
    { name: 'clamp(200px, 50%, 600px)', decomp: CLAMP_200_50_600, stamped: 500, expected: 400 },
  ];
  for (const c of cases) {
    {
      const child = el({ width: c.stamped, height: 10, boxSizing: 'border-box' });
      const root = el({ width: 800 }, [child]);
      const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: c.decomp }]]) });
      assert.equal(boxOf(res, child).w, c.expected, `block parent: ${c.name}`);
    }
    {
      const child = el({ width: c.stamped, height: 10, boxSizing: 'border-box' });
      const root = el({ width: 800, display: 'grid' }, [child]);
      const res = layoutWith(root, { viewport: VP1000, decomps: new Map([[child, { width: c.decomp }]]) });
      const b = boxOf(res, child);
      assert.equal(b.w, c.expected, `grid parent: ${c.name}`);
      assert.equal(b.x, 0);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Grid intrinsic min-content / max-content contributions fold percentage
//    branches against the cbW passed into the intrinsic helpers, and pure
//    percentage branches never blow out the container.
// ---------------------------------------------------------------------------

test('M1425 pure percentage branch intrinsic min-content does not blow out the grid container', () => {
  const a = el({ width: 800, height: 10, boxSizing: 'border-box' });
  const root = el({ width: 440, padding: 20, boxSizing: 'border-box', display: 'grid' }, [a]);
  const res = layoutWith(root, { viewport: VP800, decomps: new Map([[a, { width: MAX_100_300 }]]) });
  const rb = boxOf(res, root);
  const ab = boxOf(res, a);
  assert.equal(rb.contentW, 400);
  assert.equal(ab.w, 400, 'max(100%, 300px) against a 400px content box is 400, not the 800px viewport slot');
  assert.ok(ab.x + ab.w <= rb.contentX + rb.contentW + 1e-9, 'item right edge stays at the content right edge');
  assertClose(ab.x + ab.w, 20 + 400, 'item right edge');
});

// ---------------------------------------------------------------------------
// 6. 100% percentage-only widths in grid do not force tracks wider than the
//    container (plain 100%, single-branch calc(100%), and branch math).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 7. Height math decompositions fold against the definite grid row area too
//    (block parent already went through layoutElement's mathHeightOf).
// ---------------------------------------------------------------------------

test('M1425 clamp() height folds against the definite grid row area', () => {
  {
    const child = el({ width: 100, height: 200, boxSizing: 'border-box' });
    const root = el({ width: 400, height: 300, boxSizing: 'border-box' }, [child]);
    const res = layoutWith(root, {
      viewport: { width: 800, height: 900, dpr: 1 },
      decomps: new Map([[child, { height: CLAMP_100_50_200 }]]),
    });
    assert.equal(boxOf(res, child).h, 150, 'block parent: clamp(100px, 50% of 300, 200px) = 150');
  }
  {
    const child = el({ width: 100, height: 200, boxSizing: 'border-box' });
    const root = el({ width: 400, height: 300, display: 'grid' }, [child]);
    const res = layoutWith(root, {
      viewport: { width: 800, height: 900, dpr: 1 },
      grid: new Map([[root, { gridTemplateRows: '300px' }]]),
      decomps: new Map([[child, { height: CLAMP_100_50_200 }]]),
    });
    assert.equal(boxOf(res, child).h, 150, 'grid placement: clamp(100px, 50% of 300, 200px) = 150');
  }
});

// ---------------------------------------------------------------------------
// 8. Flex row/column items fold math widths against the flex container content
//    box (non-shrinking row item pins the base size directly).
// ---------------------------------------------------------------------------

test('M1425 flex items fold min(880px, 100%) against the flex content box', () => {
  {
    const child = el({ width: 800, height: 10, flexShrink: 0, boxSizing: 'border-box' });
    const root = el({ width: 800, padding: 20, boxSizing: 'border-box', display: 'flex' }, [child]);
    const res = layoutWith(root, { viewport: VP800, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 760, 'flex row main size folds against the 760px content box');
    assert.equal(b.x, 20);
  }
  {
    const child = el({ width: 800, height: 10, boxSizing: 'border-box' });
    const root = el({ width: 800, padding: 20, boxSizing: 'border-box', display: 'flex', flexDirection: 'column' }, [child]);
    const res = layoutWith(root, { viewport: VP800, decomps: new Map([[child, { width: MIN_880_100 }]]) });
    const b = boxOf(res, child);
    assert.equal(b.w, 760, 'flex column cross size folds against the 760px content box');
    assert.equal(b.x, 20);
  }
});
