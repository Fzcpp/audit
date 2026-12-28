// M1310: table display normalization (resolver DISPLAY slot, M709 contract) and
// table-style longhand normalization (border-collapse / border-spacing /
// caption-side) with ASCII-only keyword folding. Pure Node, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTableStyle,
  isValidTableStyleValue,
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseTableLayout,
} from '../../src/air-style/table-style.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { parseBorderSpacingValue } from '../../src/air-layout/js-layout.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const LAYOUT_ENV = { viewport: VP, rootFontSize: 16 };
// KELVIN SIGN folds to 'k' under JS toLowerCase but never under CSS ASCII
// folding; NBSP/VT are JS whitespace but not CSS whitespace.
const KELVIN = String.fromCharCode(0x212A);
const NBSP = String.fromCharCode(0xA0);
const VT = String.fromCharCode(0x0B);

const TABLE_DISPLAY_CSS = Object.freeze({
  table: DISPLAY.TABLE,
  'inline-table': DISPLAY.INLINE_TABLE,
  'table-row-group': DISPLAY.TABLE_ROW_GROUP,
  'table-header-group': DISPLAY.TABLE_HEADER_GROUP,
  'table-footer-group': DISPLAY.TABLE_FOOTER_GROUP,
  'table-row': DISPLAY.TABLE_ROW,
  'table-cell': DISPLAY.TABLE_CELL,
  'table-column-group': DISPLAY.TABLE_COLUMN_GROUP,
  'table-column': DISPLAY.TABLE_COLUMN,
  'table-caption': DISPLAY.TABLE_CAPTION,
});

function resolveNodes(nodes, rules = []) {
  const resolver = new StyleResolver();
  if (rules.length > 0) resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function displayOf(res, node) {
  return readStyleU32(res.styles.get(node), STYLE_U32.DISPLAY);
}

test('M1310 all ten table display keywords normalize (case/whitespace) to DISPLAY enum', () => {
  const keywords = Object.keys(TABLE_DISPLAY_CSS);
  assert.equal(keywords.length, 10);
  assert.deepEqual(Object.values(TABLE_DISPLAY_CSS), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  const nodes = keywords.map((kw) => el('div', { style: { display: kw } }));
  const { res } = resolveNodes(nodes);
  keywords.forEach((kw, i) => {
    assert.equal(displayOf(res, nodes[i]), TABLE_DISPLAY_CSS[kw], kw);
  });

  const variants = [
    '  Table-Cell  ',
    '\tINLINE-TABLE\n',
    ' TaBlE-RoW ',
    '\fTABLE-CAPTION\r',
    'TABLE-HEADER-GROUP',
    ' table-footer-group ',
  ];
  const expected = [
    DISPLAY.TABLE_CELL,
    DISPLAY.INLINE_TABLE,
    DISPLAY.TABLE_ROW,
    DISPLAY.TABLE_CAPTION,
    DISPLAY.TABLE_HEADER_GROUP,
    DISPLAY.TABLE_FOOTER_GROUP,
  ];
  const vnodes = variants.map((v) => el('div', { style: { display: v } }));
  const { res: res2 } = resolveNodes(vnodes);
  variants.forEach((v, i) => {
    assert.equal(displayOf(res2, vnodes[i]), expected[i], JSON.stringify(v));
  });
});

test('M1310 leaderboard: table display family + collapse/spacing/caption-side together', () => {
  const caption = el('caption');
  const headCell = el('th');
  const headRow = el('tr', { children: [headCell] });
  const head = el('thead', { children: [headRow] });
  const cell = el('td');
  const row = el('tr', { children: [cell] });
  const body = el('tbody', { children: [row] });
  const table = el('table', { className: 'board', children: [caption, head, body] });
  const { resolver, res } = resolveNodes([table], [
    {
      selector: '.board',
      declarations: { borderCollapse: ' CoLlApSe ', borderSpacing: '4px 8px', tableLayout: 'FIXED' },
    },
    { selector: 'caption', declarations: { captionSide: ' Bottom ' } },
  ]);
  assert.equal(displayOf(res, table), DISPLAY.TABLE);
  assert.equal(displayOf(res, caption), DISPLAY.TABLE_CAPTION);
  assert.equal(displayOf(res, head), DISPLAY.TABLE_HEADER_GROUP);
  assert.equal(displayOf(res, body), DISPLAY.TABLE_ROW_GROUP);
  assert.equal(displayOf(res, headRow), DISPLAY.TABLE_ROW);
  assert.equal(displayOf(res, cell), DISPLAY.TABLE_CELL);
  assert.equal(displayOf(res, headCell), DISPLAY.TABLE_CELL);
  assert.deepEqual(resolver.getTableStyle(table), {
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '4px 8px',
    captionSide: 'top',
    emptyCells: 'show',
  });
  assert.equal(resolver.getTableStyle(caption).captionSide, 'bottom');
});

test('M1310 border-collapse collapse/separate normalize case and CSS whitespace only', () => {
  assert.equal(parseBorderCollapse('collapse'), 'collapse');
  assert.equal(parseBorderCollapse('separate'), 'separate');
  assert.equal(parseBorderCollapse('  CoLlApSe  '), 'collapse');
  assert.equal(parseBorderCollapse('\tSEPARATE\r\n'), 'separate');
  assert.equal(parseBorderCollapse('\fcollapse\f'), 'collapse');
  for (const bad of ['', 'collapsed', 'separated', 'hidden', 'none', 'collapse separate', 'initial']) {
    assert.equal(parseBorderCollapse(bad), null, JSON.stringify(bad));
  }
  // NBSP and VT are not CSS whitespace: JS trim would wrongly accept them.
  assert.equal(parseBorderCollapse(NBSP + 'collapse' + NBSP), null);
  assert.equal(parseBorderCollapse(VT + 'collapse' + VT), null);
  assert.equal(parseBorderCollapse(null), null);
  assert.equal(parseBorderCollapse(42), null);
  assert.equal(isValidTableStyleValue('border-collapse', ' COLLAPSE '), true);
  assert.equal(isValidTableStyleValue('border-collapse', 'collapsed'), false);
});

test('M1310 caption-side top/bottom and logical values normalize; Kelvin sign never folds to k', () => {
  assert.equal(parseCaptionSide('top'), 'top');
  assert.equal(parseCaptionSide(' TOP '), 'top');
  assert.equal(parseCaptionSide('Bottom'), 'bottom');
  assert.equal(parseCaptionSide('\tblock-end\n'), 'block-end');
  for (const good of ['left', 'right', 'block-start', 'inline', 'inline-start', 'inline-end']) {
    assert.equal(parseCaptionSide(good), good);
    assert.equal(parseCaptionSide(good.toUpperCase()), good, good.toUpperCase());
  }
  assert.equal(parseCaptionSide('BLOC' + KELVIN + '-START'), null);
  assert.equal(parseCaptionSide('BLOC' + KELVIN + '-END'), null);
  assert.equal(parseTableLayout('FI' + KELVIN + 'ED'), null);
  assert.equal(parseTableLayout('FIXED'), 'fixed');
  for (const bad of ['', 'middle', 'above', 'top bottom', 'initial']) {
    assert.equal(parseCaptionSide(bad), null, JSON.stringify(bad));
  }
});

test('M1310 border-spacing 4px feeds both axes; 4px 8px stays [horizontal, vertical]', () => {
  assert.deepEqual(parseBorderSpacing('4px'), ['4px']);
  assert.deepEqual(parseBorderSpacing('4px 8px'), ['4px', '8px']);
  assert.deepEqual(parseBorderSpacing('  4px\t8px\n'), ['4px', '8px']);
  assert.deepEqual(parseBorderSpacing('4px\f8px'), ['4px', '8px']);

  const single = buildTableStyle(new Map([['border-spacing', '4px']]), new Set(['border-spacing']));
  assert.equal(single.borderSpacing, '4px');
  assert.deepEqual(parseBorderSpacingValue(LAYOUT_ENV, single.borderSpacing), { x: 4, y: 4 });

  const pair = buildTableStyle(new Map([['border-spacing', '4px 8px']]), new Set(['border-spacing']));
  assert.equal(pair.borderSpacing, '4px 8px');
  assert.deepEqual(parseBorderSpacingValue(LAYOUT_ENV, pair.borderSpacing), { x: 4, y: 8 });

  // The reversed pair must not swap axes.
  assert.deepEqual(parseBorderSpacingValue(LAYOUT_ENV, '8px 4px'), { x: 8, y: 4 });
});

test('M1310 border-spacing rejects invalid tokens; calc sums require CSS whitespace around +/-', () => {
  for (const bad of ['', 'auto', 'none', '50%', '-4px', '4px -8px', '4', '4px 8px 12px', '4px,8px', 'banana']) {
    assert.equal(parseBorderSpacing(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(parseBorderSpacing('calc(2px + 3px)'), ['calc(2px + 3px)']);
  assert.equal(parseBorderSpacing('calc(2px+3px)'), null);
  assert.equal(parseBorderSpacing('calc(2px - 5px)'), null);
});

test('M1310 buildTableStyle normalizes collapse/caption-side and falls back on garbage', () => {
  const rec = buildTableStyle(new Map([
    ['border-collapse', 'COLLAPSE'],
    ['border-spacing', '4px 8px'],
    ['caption-side', ' Bottom '],
  ]), new Set(['border-collapse', 'border-spacing', 'caption-side']));
  assert.equal(rec.borderCollapse, 'collapse');
  assert.equal(rec.borderSpacing, '4px 8px');
  assert.equal(rec.captionSide, 'bottom');

  const garbage = buildTableStyle(new Map([
    ['border-collapse', 'BLOC' + KELVIN],
    ['caption-side', 'BLOC' + KELVIN + '-START'],
  ]), new Set(['border-collapse', 'caption-side']));
  assert.equal(garbage.borderCollapse, 'separate');
  assert.equal(garbage.captionSide, 'top');
});
