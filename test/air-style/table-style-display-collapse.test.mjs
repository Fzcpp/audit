// M1310: table display normalization (resolver displayOverride word, M709 contract) and
// table-style longhand normalization (border-collapse / border-spacing /
// caption-side) with ASCII-only keyword folding. Pure Node, no browser.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

import {
  buildTableStyle,
  isValidTableStyleValue,
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseTableLayout,
} from '../../src/air-style/table-style.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

// M160 VALCUT VC1: value parsing evaluates through the bound value core
// adapter (no JS fallback). Bind the real unified core wasm for these tests
// and restore the previous provider afterwards.
const wasmModule = new WebAssembly.Module(
  new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const valueCoreAdapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});
const initialValueCoreProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(initialValueCoreProvider);
});
// KELVIN SIGN folds to 'k' under JS toLowerCase but never under CSS ASCII
// folding; NBSP/VT are JS whitespace but not CSS whitespace.
const KELVIN = String.fromCharCode(0x212A);
const NBSP = String.fromCharCode(0xA0);
const VT = String.fromCharCode(0x0B);

const TABLE_DISPLAY_CSS = Object.freeze({
  table: STYLE_V2_REV1_DISPLAY_OVERRIDE.table,
  'inline-table': STYLE_V2_REV1_DISPLAY_OVERRIDE['inline-table'],
  'table-row-group': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row-group'],
  'table-header-group': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-header-group'],
  'table-footer-group': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-footer-group'],
  'table-row': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row'],
  'table-cell': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell'],
  'table-column-group': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-column-group'],
  'table-column': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-column'],
  'table-caption': STYLE_V2_REV1_DISPLAY_OVERRIDE['table-caption'],
});

function resolveNodes(nodes, rules = []) {
  const resolver = createKernelTestHarness(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function displayOf(res, node) {
  return res.stylesV2.get(node)[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE];
}

test('M1310 all ten table display keywords normalize (case/whitespace) to rev1 displayOverride codes', () => {
  const keywords = Object.keys(TABLE_DISPLAY_CSS);
  assert.equal(keywords.length, 10);
  assert.deepEqual(Object.values(TABLE_DISPLAY_CSS), [9, 10, 15, 16, 17, 14, 21, 20, 19, 18]);
  const nodes = keywords.map((kw) => el('div', { style: { display: kw } }));
  const { resolver, res } = resolveNodes(nodes);
  try {
    keywords.forEach((kw, i) => {
      assert.equal(displayOf(res, nodes[i]), TABLE_DISPLAY_CSS[kw], kw);
    });
  } finally {
    resolver.dispose();
  }

  const variants = [
    '  Table-Cell  ',
    '\tINLINE-TABLE\n',
    ' TaBlE-RoW ',
    '\fTABLE-CAPTION\r',
    'TABLE-HEADER-GROUP',
    ' table-footer-group ',
  ];
  const expected = [
    STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell'],
    STYLE_V2_REV1_DISPLAY_OVERRIDE['inline-table'],
    STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row'],
    STYLE_V2_REV1_DISPLAY_OVERRIDE['table-caption'],
    STYLE_V2_REV1_DISPLAY_OVERRIDE['table-header-group'],
    STYLE_V2_REV1_DISPLAY_OVERRIDE['table-footer-group'],
  ];
  const vnodes = variants.map((v) => el('div', { style: { display: v } }));
  const { resolver: r2, res: res2 } = resolveNodes(vnodes);
  try {
    variants.forEach((v, i) => {
      assert.equal(displayOf(res2, vnodes[i]), expected[i], JSON.stringify(v));
    });
  } finally {
    r2.dispose();
  }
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
  try {
    assert.equal(displayOf(res, table), STYLE_V2_REV1_DISPLAY_OVERRIDE.table);
    assert.equal(displayOf(res, caption), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-caption']);
    assert.equal(displayOf(res, head), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-header-group']);
    assert.equal(displayOf(res, body), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row-group']);
    assert.equal(displayOf(res, headRow), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row']);
    assert.equal(displayOf(res, cell), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell']);
    assert.equal(displayOf(res, headCell), STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell']);
    assert.deepEqual(resolver.getTableStyle(table), {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '4px 8px',
      captionSide: 'top',
      emptyCells: 'show',
    });
    assert.equal(resolver.getTableStyle(caption).captionSide, 'bottom');
  } finally {
    resolver.dispose();
  }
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

  const pair = buildTableStyle(new Map([['border-spacing', '4px 8px']]), new Set(['border-spacing']));
  assert.equal(pair.borderSpacing, '4px 8px');

  // The reversed pair must not swap axes.
  assert.deepEqual(parseBorderSpacing('8px 4px'), ['8px', '4px']);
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
