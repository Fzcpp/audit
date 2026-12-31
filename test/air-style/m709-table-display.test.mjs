// M709: table-* DISPLAY enum / resolver mapping / UA defaults lockstep.
// The 80-word StyleRecord stride is unchanged: table display values are stored
// in the existing DISPLAY slot (word 0). air-layout degrades every table-*
// display to block flow until the layoutTable mission.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, UA_DEFAULT_RULES } from '../../src/air-style/resolver.mjs';
import {
  DISPLAY,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { append, doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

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

const UA_TABLE_TAGS = Object.freeze({
  table: DISPLAY.TABLE,
  caption: DISPLAY.TABLE_CAPTION,
  colgroup: DISPLAY.TABLE_COLUMN_GROUP,
  col: DISPLAY.TABLE_COLUMN,
  thead: DISPLAY.TABLE_HEADER_GROUP,
  tbody: DISPLAY.TABLE_ROW_GROUP,
  tfoot: DISPLAY.TABLE_FOOTER_GROUP,
  tr: DISPLAY.TABLE_ROW,
  td: DISPLAY.TABLE_CELL,
  th: DISPLAY.TABLE_CELL,
});

function resolveAll(nodes, rules = [], options = {}) {
  const resolver = new StyleResolver(options);
  if (rules.length > 0) resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function displayOf(res, node) {
  return readStyleU32(res.styles.get(node), STYLE_U32.DISPLAY);
}

test('M709 resolver maps all ten CSS table display keywords to DISPLAY enum values', () => {
  const keywords = Object.keys(TABLE_DISPLAY_CSS);
  assert.equal(keywords.length, 10);
  const nodes = keywords.map((keyword) => el('div', { style: { display: keyword } }));
  const { res } = resolveAll(nodes);
  for (let i = 0; i < keywords.length; i += 1) {
    const keyword = keywords[i];
    assert.equal(displayOf(res, nodes[i]), TABLE_DISPLAY_CSS[keyword], keyword);
  }
  // The table values are appended after the pre-M709 0..8 range, unique and contiguous.
  assert.deepEqual(Object.values(TABLE_DISPLAY_CSS), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  assert.equal(Object.keys(DISPLAY).length, 19);
  // Case and surrounding whitespace normalize like all other enum declarations.
  const upper = el('div', { style: { display: '  Table-Cell  ' } });
  const viaRule = el('div', { className: 'c' });
  const { res: res2 } = resolveAll([upper, viaRule], [
    { selector: '.c', declarations: { display: 'INLINE-TABLE' } },
  ]);
  assert.equal(displayOf(res2, upper), DISPLAY.TABLE_CELL);
  assert.equal(displayOf(res2, viaRule), DISPLAY.INLINE_TABLE);
});

test('M709 UA defaults give HTML table elements their table-* display values', () => {
  const tags = Object.keys(UA_TABLE_TAGS);
  const nodes = tags.map((tag) => el(tag));
  const { res } = resolveAll(nodes);
  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i];
    assert.equal(displayOf(res, nodes[i]), UA_TABLE_TAGS[tag], `${tag} display`);
  }
  const td = nodes[tags.indexOf('td')];
  const th = nodes[tags.indexOf('th')];
  assert.equal(readStyleF32(res.styles.get(td), STYLE_U32.FONT_WEIGHT), 400);
  assert.equal(readStyleF32(res.styles.get(th), STYLE_U32.FONT_WEIGHT), 700, 'th keeps UA bold');
  const selectors = UA_DEFAULT_RULES.map((rule) => rule.selector).join(', ');
  for (const tag of ['table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th']) {
    assert.ok(selectors.split(/,\s*/).includes(tag), `UA rules should cover ${tag}`);
  }
});

test('M709 table UA defaults rank below every author declaration and inline style', () => {
  const table = el('table');
  const tr = el('tr', { style: { display: 'none' } });
  const td = el('td', { className: 'cell' });
  const th = el('th', { className: 'head' });
  const { res } = resolveAll([table, tr, td, th], [
    { selector: '*', declarations: { display: 'inline-block' } },
    { selector: '.cell', declarations: { display: 'block' } },
    { selector: '.head', declarations: { display: 'table-caption' } },
  ]);
  assert.equal(displayOf(res, table), DISPLAY.INLINE_BLOCK, 'author * beats UA table default');
  assert.equal(displayOf(res, tr), DISPLAY.NONE, 'inline style beats UA tr default');
  assert.equal(displayOf(res, td), DISPLAY.BLOCK);
  assert.equal(displayOf(res, th), DISPLAY.TABLE_CAPTION);
  assert.equal(readStyleF32(res.styles.get(th), STYLE_U32.FONT_WEIGHT), 700, 'UA bold survives unrelated display override');
});

test('M709 explicit initial/unset reset table UA defaults to contract default BLOCK', () => {
  const table = el('table', { style: { display: 'initial' } });
  const td = el('td', { style: { display: 'unset' } });
  const tr = el('tr');
  const { res } = resolveAll([table, td, tr]);
  assert.equal(displayOf(res, table), DISPLAY.BLOCK);
  assert.equal(displayOf(res, td), DISPLAY.BLOCK);
  assert.equal(displayOf(res, tr), DISPLAY.TABLE_ROW, 'unrelated node keeps its UA default');

  const noUa = resolveAll([el('table'), el('tr'), el('td'), el('caption')], [], { uaDefaults: false }).res;
  for (const rec of noUa.styles.values()) {
    assert.equal(readStyleU32(rec, STYLE_U32.DISPLAY), DISPLAY.BLOCK);
  }
});

test('M709 table display values keep the 80-word record stride and side tables', () => {
  assert.equal(STYLE_STRIDE_U32, 80);
  assert.equal(STYLE_RECORD_BYTES, 320);
  const cell = el('td', { style: { display: 'table-cell', width: '50px', height: '20px' } });
  const table = el('table');
  const { resolver, res } = resolveAll([cell, table]);
  for (const node of [cell, table]) {
    const rec = res.styles.get(node);
    assert.equal(rec.u32.length, 80);
    assert.equal(rec.buffer.byteLength, 320);
  }
  assert.equal(displayOf(res, cell), DISPLAY.TABLE_CELL);
  assert.equal(displayOf(res, table), DISPLAY.TABLE);
  assert.equal(resolver.getGridStyle(cell), null, 'table display is not a grid side record');
  assert.equal(resolver.getFlexBasis(cell), null);
  assert.equal(resolver.getBackgroundLayers(cell), null);
});

test('M709 table display is not inherited by default but display:inherit copies it', () => {
  const td = el('td');
  const autoSpan = el('span');
  const explicitSpan = el('span', { style: { display: 'inherit' } });
  append(td, autoSpan);
  append(td, explicitSpan);
  const { res } = resolveAll([td]);
  assert.equal(displayOf(res, td), DISPLAY.TABLE_CELL);
  assert.equal(displayOf(res, autoSpan), DISPLAY.INLINE, 'span keeps its own UA inline default');
  assert.equal(displayOf(res, explicitSpan), DISPLAY.TABLE_CELL, 'explicit inherit copies computed parent display');
});
