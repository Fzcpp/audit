/**
 * M207 gridTracks extension emission.
 *
 * `gridTracksRowFromStyle` fills the UST1 gridTracks extension fields
 * (`autoFlow` bitmask, placement `GridLine` records, `autoColumns`/`autoRows`
 * track lists, `flags` explicit) from the resolver `gridStyle` when the
 * values differ from CSS initial values. CSS-initial defaults (`row`, `auto`
 * lines, `[{type:'auto'}]` auto tracks) stay omitted so default grid rows
 * keep their exact pre-extension shape, side-table bytes and ASV2 validity.
 * Named placement lines intern into the `gridLineNames` pool and the
 * gridTracks ref word keeps addressing the interned row.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_TRACK_KIND,
  decodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  UST1_GRID_AUTO_FLOW_COLUMN,
  UST1_GRID_AUTO_FLOW_DENSE,
  UST1_GRID_AUTO_FLOW_ROW,
  UST1_GRID_FLAG_EXPLICIT,
  UST1_GRID_LINE_INTEGER,
  UST1_GRID_LINE_NAMED,
  UST1_GRID_LINE_SPAN,
  UST1_GRID_LINE_SPAN_NAMED,
  asv2ToUst1,
  decodeUst1,
  encodeUst1,
  ust1GridTracksFieldMask,
  ust1ToAsv2,
} from '../../src/air-contracts/ust1-codec.mjs';
import { getStyleRecordV2Interner } from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

const EXT_KEYS = [
  'autoFlow', 'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
  'autoColumns', 'autoRows', 'flags',
];

function resolveRules(rules, nodes) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const root = doc(nodes);
  resolver.resolveTree(root, { viewport: VP });
  return { resolver, root };
}

function stringPoolsOf(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const pools = {};
  for (const [name, map] of Object.entries(interner)) {
    if (map.size === 0) continue;
    let maxId = 0;
    for (const id of map.values()) if (id > maxId) maxId = id;
    const pool = new Array(maxId + 1);
    for (const [value, id] of map) pool[id] = value;
    pools[name] = pool;
  }
  return pools;
}

function hasExtKeys(row) {
  return EXT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(row, key));
}

test('M207 CSS-initial gridStyle emits no extension fields and keeps base mask 0x07', () => {
  const { resolver } = resolveRules([
    {
      selector: '.g',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr 2fr',
        'grid-auto-flow': 'row',
        'grid-auto-columns': 'auto',
        'grid-auto-rows': 'auto',
        'grid-column-start': 'auto',
        'grid-row-end': 'auto',
      },
    },
    { selector: '.rows', declarations: { display: 'grid', 'grid-template-rows': '10px 20px' } },
  ], [el('div', { className: 'g' }), el('div', { className: 'rows' })]);
  const node = resolver.getStyleRecordV2SideTables();
  assert.equal(node.gridTracks.length, 2);
  for (const row of node.gridTracks) {
    assert.equal(hasExtKeys(row), false, `CSS-initial grid row carries no extension fields: ${JSON.stringify(row)}`);
    assert.deepEqual(Object.keys(row).sort(), ['axis', 'columnTracks', 'rowTracks', 'tracks']);
  }
  assert.equal(node.gridTracks[0].axis, SIDE_V2_GRID_AXIS.columns);
  assert.equal(node.gridTracks[1].axis, SIDE_V2_GRID_AXIS.rows);
  assert.equal(ust1GridTracksFieldMask(node.gridTracks), 0x07);
  const bytes = asv2ToUst1(node, { stringPools: stringPoolsOf(node) });
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.directory[7].fieldMaskLo, 0x07, 'default grid table keeps base mask 0x07');
  for (const row of decoded.tables.gridTracks) {
    assert.equal('autoFlow' in row, false, 'decoded base row carries no extension keys');
    assert.equal('autoColumns' in row, false);
  }
});

test('M207 non-default gridStyle fills autoFlow / placement / autoColumns / autoRows', () => {
  const { resolver } = resolveRules([
    {
      selector: '.ge',
      declarations: {
        display: 'grid',
        'grid-template-columns': '100px 1fr',
        'grid-template-rows': '50px',
        'grid-auto-columns': '60px 2fr',
        'grid-auto-rows': 'minmax(40px, auto)',
        'grid-auto-flow': 'column dense',
        'grid-column-start': 'header',
        'grid-column-end': 'span 2 header',
        'grid-row-start': '2',
        'grid-row-end': 'span 3',
      },
    },
  ], [el('div', { className: 'ge' })]);
  const tables = resolver.getStyleRecordV2SideTables();
  assert.equal(tables.gridTracks.length, 1);
  const row = tables.gridTracks[0];
  assert.equal(row.axis, SIDE_V2_GRID_AXIS.both);
  assert.equal(row.autoFlow, UST1_GRID_AUTO_FLOW_COLUMN | UST1_GRID_AUTO_FLOW_DENSE);
  assert.deepEqual(row.columnStart, { kind: UST1_GRID_LINE_NAMED, value: 1, name: 1 });
  assert.deepEqual(row.columnEnd, { kind: UST1_GRID_LINE_SPAN_NAMED, value: 2, name: 1 });
  assert.deepEqual(row.rowStart, { kind: UST1_GRID_LINE_INTEGER, value: 2, name: 0 });
  assert.deepEqual(row.rowEnd, { kind: UST1_GRID_LINE_SPAN, value: 3, name: 0 });
  assert.equal(row.autoColumns.length, 2);
  assert.equal(row.autoColumns[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(row.autoColumns[0].unit, 1);
  assert.equal(row.autoColumns[0].value, 60);
  assert.equal(row.autoColumns[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(row.autoColumns[1].value, 2);
  assert.equal(row.autoRows.length, 1);
  assert.equal(row.autoRows[0].kind, SIDE_V2_GRID_TRACK_KIND.minmax);
  assert.equal(row.autoRows[0].min.kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(row.autoRows[0].min.value, 40);
  assert.equal(row.autoRows[0].max.kind, SIDE_V2_GRID_TRACK_KIND.auto);
  assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT);
  assert.equal(row.templateAreas, undefined, 'v1 resolver gridStyle exposes no templateAreas (wire field removed)');
  assert.equal(row.area, undefined, 'v1 resolver gridStyle exposes no area (wire field removed)');

  // Named line ids point into the gridLineNames interner pool.
  const pools = stringPoolsOf(tables);
  assert.equal(pools.gridLineNames.length, 2);
  assert.equal(pools.gridLineNames[1], 'header');
  const interned = getStyleRecordV2Interner(tables);
  assert.equal(interned.gridLineNames.get('header'), 1);

  // UST1 round-trip: mask derives both payload bits and the fields decode back.
  assert.equal(ust1GridTracksFieldMask(tables.gridTracks), 0x1f);
  const bytes = asv2ToUst1(tables, { stringPools: pools });
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.directory[7].fieldMaskLo, 0x1f);
  assert.deepEqual(decoded.strings, ['header']);
  const drow = decoded.tables.gridTracks[0];
  assert.equal(drow.autoFlow, 6);
  assert.deepEqual(drow.columnStart, { kind: 3, value: 1, name: 1 });
  assert.deepEqual(drow.columnEnd, { kind: 4, value: 2, name: 1 });
  assert.deepEqual(drow.rowStart, { kind: 1, value: 2, name: 0 });
  assert.deepEqual(drow.rowEnd, { kind: 2, value: 3, name: 0 });
  assert.equal(drow.autoColumns.length, 2);
  assert.equal(drow.autoRows.length, 1);
  assert.equal(drow.flags, 1);
  assert.equal(encodeUst1(decoded).length, bytes.length, 'decoded extension stream re-encodes');

  // The extension now round-trips through the ASV2 translator.
  const back = ust1ToAsv2(decoded, { stringPools: pools });
  assert.deepEqual(decodeSideTablesV2(back).gridTracks, tables.gridTracks);
  // Removed templateAreas wire field fails closed on ASV2 input.
  assert.throws(
    () => asv2ToUst1({ ...tables, gridTracks: [{ ...row, templateAreas: 1 }] }, { stringPools: pools }),
    /templateAreas is not a declared field/,
  );
});

test('M207 placement lines map every normalised grid-line form', () => {
  const makes = [
    ['integer', { 'grid-column-start': '2' }, { kind: UST1_GRID_LINE_INTEGER, value: 2, name: 0 }],
    ['negative integer', { 'grid-column-start': '-1' }, { kind: UST1_GRID_LINE_INTEGER, value: 0xffffffff, name: 0 }],
    ['span', { 'grid-column-start': 'span 2' }, { kind: UST1_GRID_LINE_SPAN, value: 2, name: 0 }],
    ['named', { 'grid-column-start': 'main' }, { kind: UST1_GRID_LINE_NAMED, value: 1, name: 1 }],
    ['named nth', { 'grid-column-start': 'main 3' }, { kind: UST1_GRID_LINE_NAMED, value: 3, name: 1 }],
    ['span named', { 'grid-column-start': 'span 2 main' }, { kind: UST1_GRID_LINE_SPAN_NAMED, value: 2, name: 1 }],
    ['span named default nth', { 'grid-column-start': 'span main' }, { kind: UST1_GRID_LINE_SPAN_NAMED, value: 1, name: 1 }],
  ];
  for (const [label, lines, expected] of makes) {
    const { resolver } = resolveRules([
      {
        selector: '.l',
        declarations: { display: 'grid', 'grid-template-columns': '1fr', ...lines },
      },
    ], [el('div', { className: 'l' })]);
    const row = resolver.getStyleRecordV2SideTables().gridTracks[0];
    assert.deepEqual(row.columnStart, expected, `${label}: columnStart mapping`);
    assert.equal(row.autoFlow, undefined, `${label}: autoFlow omitted for CSS-initial row`);
    assert.equal(row.flags, UST1_GRID_FLAG_EXPLICIT, `${label}: explicit flag set`);
    assert.equal(row.autoColumns, undefined, `${label}: default autoColumns omitted`);
    assert.equal(row.autoRows, undefined, `${label}: default autoRows omitted`);
    assert.equal(ust1GridTracksFieldMask([row]), 0x07, `${label}: no auto payload -> base mask`);
    const pools = stringPoolsOf(resolver.getStyleRecordV2SideTables());
    const decoded = decodeUst1(asv2ToUst1(resolver.getStyleRecordV2SideTables(), { stringPools: pools }));
    assert.deepEqual(decoded.tables.gridTracks[0].columnStart, expected, `${label}: UST1 round-trip`);
  }
});

test('M207 row dense autoFlow and non-default auto rows/columns emit independently', () => {
  const { resolver } = resolveRules([
    {
      selector: '.a',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr',
        'grid-auto-flow': 'row dense',
        'grid-auto-rows': '40px',
      },
    },
    {
      selector: '.b',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr',
        'grid-auto-columns': '70px',
      },
    },
  ], [el('div', { className: 'a' }), el('div', { className: 'b' })]);
  const rows = resolver.getStyleRecordV2SideTables().gridTracks;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].autoFlow, UST1_GRID_AUTO_FLOW_ROW | UST1_GRID_AUTO_FLOW_DENSE);
  assert.equal(rows[0].autoRows.length, 1);
  assert.equal(rows[0].autoColumns, undefined);
  assert.equal(rows[1].autoFlow, undefined);
  assert.equal(rows[1].autoColumns.length, 1);
  assert.equal(rows[1].autoRows, undefined);
  assert.equal(ust1GridTracksFieldMask(rows), 0x07 | 0x08 | 0x10);

  const tables = resolver.getStyleRecordV2SideTables();
  const decoded = decodeUst1(asv2ToUst1(tables, { stringPools: stringPoolsOf(tables) }));
  assert.equal(decoded.directory[7].fieldMaskLo, 0x1f);
  assert.equal(decoded.tables.gridTracks[0].autoFlow, 5);
  assert.equal(decoded.tables.gridTracks[0].autoColumns.length, 0, 'empty list round-trips as empty');
  assert.equal(decoded.tables.gridTracks[1].autoColumns.length, 1);
  assert.equal(decoded.tables.gridTracks[1].autoRows.length, 0);
});

test('M207 gridStyle without template tracks emits no gridTracks row (UST1 tracks stay non-empty)', () => {
  const { resolver } = resolveRules([
    {
      selector: '.implicit',
      declarations: {
        display: 'grid',
        'grid-auto-flow': 'column',
        'grid-auto-rows': '40px',
        'grid-column-start': '2',
      },
    },
  ], [el('div', { className: 'implicit' })]);
  const tables = resolver.getStyleRecordV2SideTables();
  assert.equal(tables.gridTracks.length, 0, 'UST1 gridTracks rows require a non-empty template track list');
});

test('M207 record ref word and interner stay aligned across mixed default/extended rows', () => {
  const nodeA = el('div', { className: 'a' });
  const nodeB = el('div', { className: 'b' });
  const nodeC = el('div', { className: 'a' });
  const { resolver } = resolveRules([
    { selector: '.a', declarations: { display: 'grid', 'grid-template-columns': '1fr', 'grid-auto-flow': 'column' } },
    { selector: '.b', declarations: { display: 'grid', 'grid-template-columns': '2fr' } },
  ], [nodeA, nodeB, nodeC]);
  const refOf = (node) => resolver.getStyleRecordV2(node)[SIDE_TABLE_REF_WORD.gridTracks] >>> 0;
  const tables = resolver.getStyleRecordV2SideTables();
  assert.equal(tables.gridTracks.length, 2, 'identical extension rows dedupe to one row; default row is separate');
  const refA = refOf(nodeA);
  const refB = refOf(nodeB);
  const refC = refOf(nodeC);
  assert.equal(refA, refC, 'same extended row reuses the same id');
  assert.notEqual(refA, refB);
  assert.ok(refA >= 1 && refA <= tables.gridTracks.length);
  assert.ok(refB >= 1 && refB <= tables.gridTracks.length);
  assert.equal(hasExtKeys(tables.gridTracks[refB - 1]), false, 'default row id points at the base row');
  assert.equal(tables.gridTracks[refA - 1].autoFlow, 2, 'extended row id points at the autoFlow row');
});
