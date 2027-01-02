// M1165/M1166: clash-royale deck screen layout regression.
//
// Root cause of the deck-screen overlap/missing-rail screenshot: the
// shared wrapper rule `.screen-panel > * { width: min(1180px, 100%);
// margin-inline: auto; }` was folded by the style resolver against the
// VIEWPORT width (1000px) into a plain 1000px width slot. In the
// 1000x900 viewport the padded screen's content box is only 920px, so
// the wrapper (and with it `.deck-layout`'s `minmax(0,1fr) 332px`
// grid, the header pills and the right rail) overflowed 80px to the
// right and the rail/pills painted off-viewport. Card aspect-ratio
// heights were already correct (M926 hook); the overlap was the
// overflowed grid, not track sizing.
//
// Chain pinned here:
//   CSS `width: min(1180px, 100%)` (resolver slot folds to 1000px)
//     -> layout-options getMathLengthDecomps decomposition
//     -> js-layout folds the decomposition against the containing
//        block (920px content box) -> wrapper 920px, grid columns
//        564px + 332px rail fully inside the viewport.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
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
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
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

const defaultEngine = createRustLayout();

const STYLE_DEFAULTS = Object.freeze({
  display: 'block', position: 'static', boxSizing: 'content-box',
  overflowX: 'visible', overflowY: 'visible',
  flexDirection: 'row', flexWrap: 'nowrap', alignItems: 'stretch', justifyContent: 'flex-start',
  whiteSpace: 'normal', fontSize: 16, lineHeight: '19.2px', flexGrow: 0, flexShrink: 1,
});
const LEN_KEYS = ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom'];
const NUMBER_KEYS = ['fontSize', 'opacity', 'flexGrow', 'flexShrink', 'marginTop', 'marginLeft', 'marginRight', 'marginBottom', 'paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth'];
const ENUM_KEYS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace', 'verticalAlign'];

function lengthValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (value === 'auto') return 'auto';
    if (value.endsWith('%')) return { value: Number(value.slice(0, -1)), unit: '%' };
    if (value.endsWith('px')) return { value: Number(value.slice(0, -2)), unit: 'px' };
    return Number(value);
  }
  return value;
}

function makeStyle(spec = {}) {
  const fields = { ...STYLE_DEFAULTS };
  for (const key of LEN_KEYS) {
    if (spec[key] !== undefined) fields[key] = lengthValue(spec[key]);
  }
  for (const key of NUMBER_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  for (const key of ENUM_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  if (spec.overflow !== undefined) {
    fields.overflowX = spec.overflow;
    fields.overflowY = spec.overflow;
  }
  if (spec.lineHeight !== undefined) fields.lineHeight = typeof spec.lineHeight === 'number' ? `${spec.lineHeight}px` : spec.lineHeight;
  if (spec.gapX !== undefined) fields.columnGap = spec.gapX;
  if (spec.gapY !== undefined) fields.rowGap = spec.gapY;
  if (spec.padding !== undefined) for (const key of ['paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom']) fields[key] = spec.padding;
  if (spec.border !== undefined) for (const key of ['borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth']) fields[key] = spec.border;
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = []) {
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record: makeStyle(styleSpec || {}) };
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return {
    type: 'text', nodeType: 3, text: value, textContent: value,
    record, styleRecordV2: record, children: [], childNodes: [],
  };
}

function getStyleRecord(node) {
  return node && node.record ? node.record : null;
}

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return defaultEngine.layoutTree(root, {
    getStyleRecord,
    viewport,
    ...rest,
  });
}

function boxOf(res, node) {
  const b = res.nodes.get(node);
  assert.ok(b, 'layout box exists');
  return b;
}

// ---------------------------------------------------------------------------
// js-layout unit: math-width decomposition against the containing block
// ---------------------------------------------------------------------------

test('M1166 math width: min(1180px, 100%) folds against the containing block, not the resolver slot', () => {
  const decomp = {
    width: {
      type: 'min',
      expression: 'min(1180px, 100%)',
      branches: [
        { pct: 0, px: 1180 },
        { pct: 100, px: 0 },
      ],
    },
  };
  const child = el({ width: 1180, height: 10, marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' });
  const root = el({ width: 1000, padding: 40, boxSizing: 'border-box' }, [child]);
  const res = layout(root, {
    viewport: VP,
    getMathLengthDecomps: (node) => (node === child ? decomp : undefined),
  });
  const b = boxOf(res, child);
  assert.equal(b.w, 920, 'min(1180px, 100%) of a 920px content box');
  assert.equal(b.x, 40, 'auto margins see zero free space, box stays at the padding edge');
});

test('M1166 math width: min(1180px, 100%) caps at 1180px and centers in a wider block', () => {
  const decomp = {
    width: {
      type: 'min',
      expression: 'min(1180px, 100%)',
      branches: [
        { pct: 0, px: 1180 },
        { pct: 100, px: 0 },
      ],
    },
  };
  const child = el({ width: 1480, height: 10, marginLeft: 'auto', marginRight: 'auto', boxSizing: 'border-box' });
  const root = el({ width: 1480, padding: 40, boxSizing: 'border-box' }, [child]);
  const engine = createLayoutEngine({
    getMathLengthDecomps: (node) => (node === child ? decomp : undefined),
  });
  const res = engine.layoutTree(root, { getStyleRecord, viewport: VP });
  const b = boxOf(res, child);
  assert.equal(b.w, 1180, 'cap wins over the 1400px content box');
  assert.equal(b.x, 150, '40px padding + (1400-1180)/2 auto-margin centering');
});

test('M1166 math height: min() height folds against the containing-block height', () => {
  const decomp = {
    height: {
      type: 'min',
      expression: 'min(200px, 50%)',
      branches: [
        { pct: 0, px: 200 },
        { pct: 50, px: 0 },
      ],
    },
  };
  const child = el({ width: 100, height: 200, boxSizing: 'border-box' });
  const root = el({ width: 400, height: 300, boxSizing: 'border-box' }, [child]);
  const res = layout(root, {
    viewport: VP,
    getMathLengthDecomps: (node) => (node === child ? decomp : undefined),
  });
  const b = boxOf(res, child);
  assert.equal(b.h, 150, 'min(200px, 50% of 300px)');
});

// ---------------------------------------------------------------------------
// Deck-shaped integration through the real resolver + assembly hooks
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

function layoutDeck() {
  const html = '<section class="screen-panel"><header class="screen-head"><button class="back-btn">← 返回</button><div class="deck-head-stats"><div class="avg-box">平均圣水<b>3.1</b></div></div></header><div class="deck-layout"><div class="deck-main"><div class="deck-slots"><button class="card">骑士</button><button class="card">弓箭手</button><button class="card">骷髅兵</button><button class="card">火球</button></div></div><aside class="deck-side"><div class="card-detail">骑士</div></aside></div></section>';
  const doc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness([
    decls({ selector: '*', declarations: [['box-sizing', 'border-box']] }),
    decls({ selector: '.screen-panel', declarations: [['position', 'fixed'], ['inset', '0'], ['padding-left', '40px'], ['padding-right', '40px']] }),
    decls({ selector: '.screen-panel > *', declarations: [['width', 'min(1180px, 100%)'], ['margin-inline', 'auto']] }),
    decls({ selector: '.deck-layout', declarations: [['display', 'grid'], ['grid-template-columns', 'minmax(0, 1fr) 332px'], ['column-gap', '24px']] }),
    decls({ selector: '.deck-main', declarations: [['min-width', '0']] }),
    decls({ selector: '.deck-slots', declarations: [['display', 'grid'], ['grid-template-columns', 'repeat(4, minmax(0, 1fr))'], ['gap', '7px'], ['padding', '12px']] }),
    decls({ selector: '.card', declarations: [['width', '100%'], ['aspect-ratio', '3 / 4']] }),
    decls({ selector: '.screen-head', declarations: [['display', 'flex']] }),
  ]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VP });
    const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    assert.equal(typeof hooks.getMathLengthDecomps, 'function', 'kernel style facade serves the math-length hook');
    const engine = createLayoutEngine({
      measureTextRun: (input) => ({ width: Array.from(input.text).length * 10, height: 20 }),
    });
    const ctx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecordV2: (node, pseudo) => view.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => view.getStyleRecordV2SideTables(),
    }, hooks, {}, VP);
    const res = engine.layoutTree(doc.documentElement, ctx);
    const head = findByClass(doc.documentElement, 'screen-head');
    const layoutEl = findByClass(doc.documentElement, 'deck-layout');
    const main = findByClass(doc.documentElement, 'deck-main');
    const rail = findByClass(doc.documentElement, 'deck-side');
    const pills = findByClass(doc.documentElement, 'deck-head-stats');
    const slots = findByClass(doc.documentElement, 'deck-slots');
    assert.ok(head && layoutEl && main && rail && pills && slots, 'deck nodes found');
    return { res, head, layoutEl, main, rail, pills, slots };
  } finally {
    resolver.dispose();
  }
}

test('M1166 deck layout: min(1180px, 100%) wrapper keeps the 332px rail and pills inside the viewport', () => {
  const { res, head, layoutEl, main, rail, pills, slots } = layoutDeck();

  const headBox = boxOf(res, head);
  assert.equal(headBox.x, 40);
  assert.equal(headBox.w, 920, 'wrapper width is min(1180px, 100%) of the 920px content box');

  const layoutBox = boxOf(res, layoutEl);
  assert.equal(layoutBox.w, 920);

  const mainBox = boxOf(res, main);
  assert.equal(mainBox.w, 564, '1fr column = 920 - 332 - 24 gap');

  const railBox = boxOf(res, rail);
  assert.equal(railBox.w, 332);
  assert.equal(railBox.x, 628, 'rail starts after main + gap');
  assert.ok(railBox.x + railBox.w <= VP.width, 'right rail fully inside the viewport');

  const pillsBox = boxOf(res, pills);
  assert.ok(pillsBox.x + pillsBox.w <= VP.width, 'header pills inside the viewport');

  // The four slot cards keep the 3/4 aspect ratio and never overlap:
  // each sits on the 4-column track pitch inside the deck-main column.
  const cards = (slots.childNodes || []).filter((n) => n.nodeType === 1);
  assert.equal(cards.length, 4);
  const slotsBox = boxOf(res, slots);
  assert.equal(slotsBox.w, 564);
  const boxes = cards.map((c) => boxOf(res, c));
  for (const b of boxes) {
    assert.ok(Math.abs(b.contentH - (b.contentW * 4) / 3) < 0.01, `card content keeps 3/4 ratio (contentW=${b.contentW} contentH=${b.contentH} w=${b.w} h=${b.h})`);
    assert.ok(b.x >= slotsBox.x && b.x + b.w <= slotsBox.x + slotsBox.w + 1, 'card inside the slots grid');
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(overlap, false, `slot cards ${i} and ${j} must not overlap`);
    }
  }
});

test('M1166 deck layout: kernel grid keeps the wrapper inset, 332px rail track and 3/4 slot cards aligned', () => {
  const { res, head, rail, slots } = layoutDeck();

  const headBox = boxOf(res, head);
  assert.equal(headBox.x, 40, 'wrapper starts at the 40px padding edge');

  const railBox = boxOf(res, rail);
  assert.equal(railBox.w, 332, 'rail column keeps the 332px grid track');

  // The four slot cards keep the 3/4 aspect ratio and never overlap.
  const cards = (slots.childNodes || []).filter((n) => n.nodeType === 1);
  assert.equal(cards.length, 4);
  const slotsBox = boxOf(res, slots);
  const boxes = cards.map((c) => boxOf(res, c));
  for (const b of boxes) {
    assert.ok(Math.abs(b.contentH - (b.contentW * 4) / 3) < 0.01, `card content keeps 3/4 ratio (contentW=${b.contentW} contentH=${b.contentH} w=${b.w} h=${b.h})`);
    assert.ok(b.x >= slotsBox.x && b.x + b.w <= slotsBox.x + slotsBox.w + 1, 'card inside the slots grid');
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(overlap, false, `slot cards ${i} and ${j} must not overlap`);
    }
  }
});
