/**
 * M459 GRIDFIX: CSS grid `justify-content` default is `normal` (word 67 =
 * STYLE_V2_ENUM.alignment.normal) while flex keeps the legacy flex-start
 * default (code 2). Placement-only grid children (grid-column/grid-row with no
 * template track list) emit a UST1 gridTracks row carrying one implicit auto
 * track plus the placement payload; nodes without placement payload keep ref
 * word 115 == 0.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_ENUM, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_TRACK_KIND,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  asv2ToUst1,
  decodeUst1,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function asv2Of(tables) {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = tables[kind] || [];
  return out;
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
  if (Array.isArray(tables.gridLineNames) && tables.gridLineNames.length > 0) {
    pools.gridLineNames = [undefined, ...tables.gridLineNames];
  }
  return pools;
}

test('grid containers default justify-content to normal; explicit values and flex stay unchanged', () => {
  const gridDefault = el('div', { className: 'grid-default' });
  const gridExplicit = el('div', { className: 'grid-explicit' });
  const flexDefault = el('div', { className: 'flex-default' });
  const harness = createKernelTestHarness([
    { selector: '.grid-default', declarations: { display: 'grid' } },
    {
      selector: '.grid-explicit',
      declarations: { display: 'grid', 'justify-content': 'flex-start' },
    },
    { selector: '.flex-default', declarations: { display: 'flex' } },
  ]);
  try {
    harness.resolveTree(doc([gridDefault, gridExplicit, flexDefault]), { viewport: VP });

    const gridDefaultRow = harness.getStyleRecordV2(gridDefault);
    assert.equal(
      gridDefaultRow[STYLE_V2_WORD.JUSTIFY_CONTENT] >>> 0,
      STYLE_V2_ENUM.alignment.normal,
      'undeclared grid justify-content emits normal (8), not legacy flex-start',
    );
    assert.equal(
      harness.getStyleRecordV2(gridExplicit)[STYLE_V2_WORD.JUSTIFY_CONTENT] >>> 0,
      STYLE_V2_ENUM.alignment['flex-start'],
      'explicit grid justify-content: flex-start keeps code 2',
    );
    assert.equal(
      harness.getStyleRecordV2(flexDefault)[STYLE_V2_WORD.JUSTIFY_CONTENT] >>> 0,
      STYLE_V2_ENUM.alignment['flex-start'],
      'flex container default justify-content stays legacy flex-start (2)',
    );
  } finally {
    harness.dispose();
  }
});

test('placement-only grid child keeps gridStyle and a 1-auto-track UST1 gridTracks row', () => {
  const child = el('div', { className: 'placed' });
  const harness = createKernelTestHarness([
    { selector: '.placed', declarations: { 'grid-column': '2' } },
  ]);
  try {
    harness.resolveTree(doc([child]), { viewport: VP });
    const style = harness.getGridStyle(child);
    assert.ok(style !== null, 'placement-only child keeps a grid side record');
    assert.equal(style.columnStart, '2', 'columnStart carries the declared grid line');

    const tables = harness.getStyleRecordV2SideTables();
    const asv2 = asv2Of(tables);
    assert.equal(asv2.gridTracks.length, 1, 'placement payload interns one gridTracks row');
    const row = asv2.gridTracks[0];
    assert.equal(row.axis, SIDE_V2_GRID_AXIS.columns);
    assert.equal(row.tracks.length, 1, 'implicit auto track keeps UST1 tracks non-empty');
    assert.equal(row.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.auto);
    assert.equal(row.flags, 1, 'explicit placement flag');

    const bytes = asv2ToUst1(asv2, { stringPools: stringPoolsOf(tables) });
    const decoded = decodeUst1(bytes);
    assert.equal(decoded.tables.gridTracks.length, 1);
    assert.equal(decoded.tables.gridTracks[0].tracks.length, 1);
    assert.equal(decoded.tables.gridTracks[0].tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.auto);
    assert.deepEqual(decoded.tables.gridTracks[0].columnStart, { kind: 1, value: 2, name: 0 });
    assert.equal(encodeUst1(decoded).length, bytes.length, 'decoded placement row re-encodes');
  } finally {
    harness.dispose();
  }
});

test('plain nodes without placement keep gridTracks ref word 0', () => {
  const plain = el('div', { className: 'plain' });
  const harness = createKernelTestHarness([
    { selector: '.plain', declarations: { color: 'red', display: 'block' } },
  ]);
  try {
    harness.resolveTree(doc([plain]), { viewport: VP });
    const row = harness.getStyleRecordV2(plain);
    assert.equal(row[SIDE_TABLE_REF_WORD.gridTracks] >>> 0, 0, 'plain node references no gridTracks row');
    assert.equal(harness.getGridStyle(plain), null, 'plain node has no grid side record');
    assert.equal(harness.getStyleRecordV2SideTables().gridTracks.length, 0);
  } finally {
    harness.dispose();
  }
});
