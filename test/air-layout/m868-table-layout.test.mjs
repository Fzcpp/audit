// M868: real table formatting (layoutTable) replacing the M709 BLOCK
// degradation for genuine table boxes. Orphan table-internal boxes outside a
// table keep the M709 block fallback (pinned in m709-table-display-degradation
// .test.mjs, updated selectively). Expected geometry was measured against the
// implemented simplified algorithms (M823 study): auto widths distribute
// proportionally to min/max-content contributions inside a definite table
// width, fixed widths take col/first-row hints plus equal share, and
// border-separate spacing follows h between border boxes plus h/v around.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { charMeasurer, createRawLayout, layoutTree as helperLayoutTree } from './helpers.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';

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
  let displayOverride = null;
  if (spec.display !== undefined) {
    const kw = spec.display;
    const rev1Code = STYLE_V2_REV1_DISPLAY_OVERRIDE[kw];
    if (rev1Code !== undefined) {
      displayOverride = rev1Code;
      fields.display = kw === 'table' || kw === 'inline-table' ? kw : 'block';
    }
  }
  const words = encodeStyleRecordV2(fields);
  if (displayOverride !== null) {
    words[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
    words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = displayOverride;
  }
  return words;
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
  return helperLayoutTree(root, { getStyleRecord, viewport, ...rest });
}

function layoutTree(root, options = {}) {
  return layout(root, options);
}

function rectOf(res, node) {
  const box = res.nodes.get(node);
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function assertRect(res, node, expected, label) {
  assert.deepEqual(rectOf(res, node), expected, label);
}

test('M868 auto-width table shrink-to-fits its column max-content widths', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const tr = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table' }, [tr]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
  assertRect(res, table, [0, 0, 180, 15]);
});

test('M868 fixed layout: first-row widths win, remainder shares equally', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const row = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table', width: 200 }, [row]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ tableLayout: 'fixed' }) });
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
  assertRect(res, table, [0, 0, 200, 15]);
});

test('M868 colspan occupies multiple columns and pushes following cells right', () => {
  const a = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
  const b = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  a.colspan = 2;
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [a]), el({ display: 'table-row' }, [b, c])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 200, 30]);
  assertRect(res, b, [0, 30, 100, 10]);
  assertRect(res, c, [100, 30, 100, 10]);
  assertRect(res, table, [0, 0, 200, 40]);
});

test('M868 colspan via options.getTableSpan hook', () => {
  const a = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
  const b = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [a]), el({ display: 'table-row' }, [b, c])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableSpan: (n) => (n === a ? { colspan: 2 } : null) });
  assertRect(res, a, [0, 0, 200, 30]);
  assertRect(res, b, [0, 30, 100, 10]);
  assertRect(res, c, [100, 30, 100, 10]);
});

test('M868 rowspan occupies later rows and distributes tall-cell height deficit', () => {
  const a = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 40 })]);
  const b = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  a.rowspan = 2;
  const table = el({ display: 'table', width: 200 }, [
    el({ display: 'table-row' }, [a, b]),
    el({ display: 'table-row' }, [c]),
  ]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  // Single-row heights are 10/10; the 40px spanning cell adds 10px to each.
  assertRect(res, a, [0, 0, 100, 40]);
  assertRect(res, b, [100, 0, 100, 20]);
  assertRect(res, c, [100, 20, 100, 20]);
  assertRect(res, table, [0, 0, 200, 40]);
});

test('M868 caption-side top places the caption above the grid', () => {
  const cap = el({ display: 'table-caption', height: 12 }, [el({ width: 20, height: 12 })]);
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [cap, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, cap, [0, 0, 200, 12]);
  assertRect(res, td1, [0, 12, 200, 10]);
  assertRect(res, table, [0, 0, 200, 22]);
});

test('M868 caption-side bottom places the caption below the grid', () => {
  const cap = el({ display: 'table-caption', height: 12 }, [el({ width: 20, height: 12 })]);
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [cap, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ captionSide: 'bottom' }) });
  assertRect(res, cap, [0, 10, 200, 12]);
  assertRect(res, td1, [0, 0, 200, 10]);
  assertRect(res, table, [0, 0, 200, 22]);
});

test('M868 baseline alignment keeps the short cell box at the row top', () => {
  const tall = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 40 })]);
  const inner = el({ width: 10, height: 10 });
  const small = el({ display: 'table-cell', width: 100 }, [inner]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [tall, small])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, small, [100, 0, 100, 40]);
  assert.equal(res.nodes.get(inner).y, 0, 'unshifted content stays at the cell top (no text baseline)');
});

test('M868 anonymous fixup cells never leak into result nodes', () => {
  const stray = el({ width: 50, height: 7 });
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [stray, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  const visited = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object' || visited.has(n)) return;
    visited.add(n);
    for (const kid of n.childNodes || n.children || []) walk(kid);
  };
  walk(root);
  assert.equal(res.nodes.size, visited.size, 'result nodes are exactly the source tree');
  for (const key of res.nodes.keys()) {
    assert.equal(key.tag === 'table-anon-cell', false, 'no synthetic table-anon-cell node in result');
    assert.equal(visited.has(key), true, 'every result key is a source node');
  }
});

test('M868 overflow:hidden row/group gets a paddingBox-based selfClip', () => {
  const inner = el({ width: 10, height: 10 });
  const td = el({ display: 'table-cell', width: 200 }, [inner]);
  const tr = el({ display: 'table-row', overflow: 'hidden' }, [td]);
  const table = el({ display: 'table', width: 200 }, [tr]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  const rowBox = res.nodes.get(tr);
  assert.equal(rowBox.scrollWidth, 200, 'row finished with a paddingBox-based scrollWidth');
  const cellBox = res.nodes.get(td);
  assert.deepEqual(cellBox.clipRect, [0, 0, 200, 10], 'cell inherits the row padding-box clip');
  // Group-overflow variant: thead clips its cells.
  const gInner = el({ width: 10, height: 10 });
  const gTd = el({ display: 'table-cell', width: 200 }, [gInner]);
  const thead = el({ display: 'table-header-group', overflow: 'hidden' }, [el({ display: 'table-row' }, [gTd])]);
  const gtable = el({ display: 'table', width: 200 }, [thead]);
  const groot = el({ width: 300 }, [gtable]);
  const gres = layout(groot);
  assert.equal(gres.nodes.get(thead).scrollWidth, 200, 'group finished with a paddingBox-based scrollWidth');
  assert.deepEqual(gres.nodes.get(gTd).clipRect, [0, 0, 200, 10], 'cell inherits the group padding-box clip');
});

test('M868 undeclared vertical-align defaults to baseline alignment of first lines', () => {
  const t1 = text('hi');
  const c1 = el({ display: 'table-cell', width: 100 }, [t1]);
  const t2 = text('i');
  const c2 = el({ display: 'table-cell', width: 100 }, [t2]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [c1, c2])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assertRect(res, t1, [0, 0, 20, 20]);
  assertRect(res, t2, [100, 0, 10, 20]);
  assertRect(res, c1, [0, 0, 100, 20]);
  assertRect(res, c2, [100, 0, 100, 20]);
});

test('M868 anonymous fixup wraps stray blocks in anonymous cells', () => {
  const stray = el({ width: 50, height: 7 });
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [stray, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, stray, [0, 0, 50, 7]);
  // Stray content forms its own anonymous row above the real row.
  assertRect(res, td1, [0, 7, 200, 10]);
  assertRect(res, table, [0, 0, 200, 17]);
});

test('M868 nested table inside a cell lays out recursively', () => {
  const itd = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const itable = el({ display: 'table', width: 80 }, [el({ display: 'table-row' }, [itd])]);
  const td1 = el({ display: 'table-cell', width: 100 }, [itable]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, itd, [0, 0, 80, 10]);
  assertRect(res, itable, [0, 0, 80, 10]);
  assertRect(res, td1, [0, 0, 200, 10]);
  assertRect(res, table, [0, 0, 200, 10]);
});

test('M868 engine-level getTableStyle/getTableSpan defaults apply and per-call hooks win', () => {
  const build = () => {
    const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
    const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
    const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
    const root = el({ width: 300 }, [table]);
    return { td1, td2, root };
  };
  {
    const { td1, td2, root } = build();
    const engine = createLayoutEngine({ getTableStyle: () => ({ tableLayout: 'fixed' }) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, td1, [0, 0, 100, 15]);
    assertRect(res, td2, [100, 0, 80, 15]);
  }
  {
    const { td1, td2, root } = build();
    const engine = createLayoutEngine({ getTableStyle: () => ({ borderSpacing: '9px' }) });
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 800, height: 600 },
      getTableStyle: () => ({ tableLayout: 'fixed' }),
    });
    assertRect(res, td1, [0, 0, 100, 15]);
    assertRect(res, td2, [100, 0, 80, 15]);
  }
  {
    // Engine-level getTableSpan default (colspan=2 on the first cell of a
    // two-row table) applies when no per-call hook is given.
    const td1 = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
    const td2 = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
    const td3 = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
    const table = el({ display: 'table', width: 200 }, [
      el({ display: 'table-row' }, [td1]),
      el({ display: 'table-row' }, [td2, td3]),
    ]);
    const root = el({ width: 300 }, [table]);
    const js = createRawLayout({ getTableSpan: (n) => (n === td1 ? { colspan: 2 } : null) });
    const res = js.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, td1, [0, 0, 200, 30]);
    assertRect(res, td2, [0, 30, 100, 10]);
  }
});

test('M868 table dispatch never calls options.getGridStyle', () => {
  let gridCalls = 0;
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, {
    getGridStyle: () => {
      gridCalls += 1;
      return { gridTemplateColumns: '50px 50px' };
    },
  });
  assert.equal(gridCalls, 0);
  assertRect(res, td1, [0, 0, 200, 10]);
});

test('M868 r3 (P2-1): overflow:hidden row scrollWidth ignores later wider rows', () => {
  const wide = el({ width: 500, height: 10 });
  const td2 = el({ display: 'table-cell', width: 200 }, [wide]);
  const row2 = el({ display: 'table-row' }, [td2]);
  const inner1 = el({ width: 10, height: 10 });
  const td1 = el({ display: 'table-cell', width: 200 }, [inner1]);
  const row1 = el({ display: 'table-row', overflow: 'hidden' }, [td1]);
  const table = el({ display: 'table', width: 200 }, [row1, row2]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, wide, [0, 10, 500, 10], 'second-row child overflows the 200px table');
  assert.equal(res.nodes.get(row1).scrollWidth, 200, 'first row keeps its own (fitting) scrollWidth');
  assert.deepEqual(res.nodes.get(td1).clipRect, [0, 0, 200, 10], 'cell clip stays at the row padding box');
  // Positive control: a row whose own content is wide still reports its overflow.
  const ownWide = el({ width: 500, height: 10 });
  const wtd = el({ display: 'table-cell', width: 200 }, [ownWide]);
  const wrow = el({ display: 'table-row', overflow: 'hidden' }, [wtd]);
  const wtable = el({ display: 'table', width: 200 }, [wrow]);
  const wroot = el({ width: 300 }, [wtable]);
  const wres = layout(wroot);
  assert.equal(wres.nodes.get(wrow).scrollWidth, 500, 'own wide content still drives scrollWidth');
});

test('M868 r3 (P2-1): overflow:hidden thead scrollWidth ignores a wider tbody', () => {
  const head = el({ width: 10, height: 10 });
  const htd = el({ display: 'table-cell', width: 200 }, [head]);
  const thead = el({ display: 'table-header-group', overflow: 'hidden' }, [el({ display: 'table-row' }, [htd])]);
  const wideBody = el({ width: 500, height: 10 });
  const btd = el({ display: 'table-cell', width: 200 }, [wideBody]);
  const tbody = el({ display: 'table-row-group' }, [el({ display: 'table-row' }, [btd])]);
  const table = el({ display: 'table', width: 200 }, [thead, tbody]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, wideBody, [0, 10, 500, 10], 'tbody child overflows the 200px table');
  assert.equal(res.nodes.get(thead).scrollWidth, 200, 'thead keeps its own (fitting) scrollWidth');
  assert.deepEqual(res.nodes.get(htd).clipRect, [0, 0, 200, 10], 'header cell inherits the group padding-box clip');
});

test('M868 r3 (P2-2 KEEP): engine-level M844 flex hooks forwarded by createLayoutEngine', () => {
  // getAlignSelf: engine-level flex-end moves the item to the cross end;
  // a default engine (no hooks) leaves it at flex-start.
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getAlignSelf: (n) => (n === b ? 'flex-end' : undefined) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 0, 50, 20]);
    assertRect(res, b, [50, 60, 50, 20], 'engine-level getAlignSelf flex-end moves the item');
  }
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine();
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, b, [50, 0, 50, 20], 'default engine keeps flex-start (no hooks forwarded means no change)');
  }
  // getFlexStyle: engine-level alignSelf stretch stretches an auto-height item.
  {
    const a = el({ width: 50 }, [el({ height: 20 })]);
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({
      getFlexStyle: (n) => (n === a ? { alignSelf: 'stretch' } : null),
    });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 0, 50, 80], 'engine-level getFlexStyle stretch applies');
    assertRect(res, b, [50, 0, 50, 20]);
  }
  // getAlignContent: engine-level flex-end packs wrapped lines at the cross end.
  {
    const a = el({ width: 60, height: 20 });
    const b = el({ width: 60, height: 20 });
    const root = el({
      display: 'flex', flexWrap: 'wrap', width: 100, height: 100, alignItems: 'flex-start',
    }, [a, b]);
    const engine = createLayoutEngine({
      getAlignContent: (n) => (n === root ? 'flex-end' : undefined),
    });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 60, 60, 20], 'engine-level getAlignContent applies');
    assertRect(res, b, [0, 80, 60, 20]);
  }
  // getFlexOrder: engine-level order reorders the main axis.
  {
    const a = el({ width: 50, height: 10 });
    const b = el({ width: 50, height: 10 });
    const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getFlexOrder: (n) => (n === a ? 1 : 0) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [50, 0, 50, 10], 'engine-level getFlexOrder applies');
    assertRect(res, b, [0, 0, 50, 10]);
  }
  // Per-call getAlignSelf still wins over the engine-level default.
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getAlignSelf: () => 'flex-end' });
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 800, height: 600 },
      getAlignSelf: () => undefined,
    });
    assertRect(res, b, [50, 0, 50, 20], 'per-call hook overrides the engine-level default');
  }
});

test('M868 layoutTree standalone export honors table hooks', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
  const root = el({ width: 300 }, [table]);
  const res = layoutTree(root, {
    getStyleRecord,
    viewport: { width: 800, height: 600 },
    getTableStyle: () => ({ tableLayout: 'fixed' }),
  });
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
});
