/**
 * M224 ASV2 gridTracks extension representation.
 *
 * The ASV2 schema, validator and binary codec carry the full gridTracks
 * extension emitted by the resolver/emitter: autoFlow, placement GridLines,
 * flags and autoColumns/autoRows track lists. The removed templateAreas and
 * area wire fields fail closed as unknown fields. Extension rows round-trip
 * through ASV2 and through the ASV2 <-> UST1 translator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_LINE_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  collectSideRowErrors,
  collectSideTablesErrors,
} from '../../src/air-contracts/style-side-tables-validate.mjs';
import {
  SIDE_TABLES_V2_SCHEMA,
} from '../../src/air-contracts/style-side-tables-schema.mjs';
import {
  canonicalizeSideTables,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';
import {
  asv2ToUst1,
  decodeUst1,
  ust1ToAsv2,
} from '../../src/air-contracts/ust1-codec.mjs';

function track(overrides = {}) {
  return {
    kind: SIDE_V2_GRID_TRACK_KIND.auto,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...overrides,
  };
}

function extRow(overrides = {}) {
  return {
    axis: 3,
    tracks: [track()],
    columnTracks: [track()],
    rowTracks: [track({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, nameIds: [2] })],
    autoFlow: SIDE_V2_GRID_AUTO_FLOW.row | SIDE_V2_GRID_AUTO_FLOW.dense,
    columnStart: { kind: SIDE_V2_GRID_LINE_KIND.named, value: 1, name: 1 },
    columnEnd: { kind: SIDE_V2_GRID_LINE_KIND.spanNamed, value: 2, name: 1 },
    rowStart: { kind: SIDE_V2_GRID_LINE_KIND.integer, value: 2, name: 0 },
    rowEnd: { kind: SIDE_V2_GRID_LINE_KIND.span, value: 3, name: 0 },
    flags: SIDE_V2_GRID_FLAG.explicit,
    autoColumns: [track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 60 })],
    autoRows: [track({
      kind: SIDE_V2_GRID_TRACK_KIND.minmax,
      min: track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 40 }),
      max: track(),
    })],
    ...overrides,
  };
}

test('M224 ASV2 schema declares the gridTracks extension fields and array bounds', () => {
  const grid = SIDE_TABLES_V2_SCHEMA.gridTracks;
  const fieldNames = grid.fields.map((field) => field.name);
  for (const name of [
    'autoFlow', 'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
    'flags', 'autoColumns', 'autoRows',
  ]) {
    assert.ok(fieldNames.includes(name), `schema declares gridTracks.${name}`);
  }
  assert.equal(fieldNames.includes('templateAreas'), false, 'dead templateAreas field removed from schema');
  assert.equal(fieldNames.includes('area'), false, 'dead area field removed from schema');
  for (const arrayName of ['tracks', 'columnTracks', 'rowTracks', 'autoColumns', 'autoRows']) {
    const entry = grid.arrays.find((array) => array.name === arrayName);
    assert.ok(entry, `schema declares ${arrayName} array bounds`);
    assert.equal(entry.min, arrayName === 'tracks' ? 1 : 0);
    assert.equal(entry.max, 4096);
  }
});

test('M224 ASV2 validator accepts the emitted extension and fills CSS-initial defaults', () => {
  assert.deepEqual(collectSideRowErrors('gridTracks', extRow()), []);
  assert.deepEqual(collectSideRowErrors('gridTracks', { axis: 1, tracks: [track()] }), []);
  // Explicit flag with all-default payload is valid (declared empty grid data).
  assert.deepEqual(collectSideRowErrors('gridTracks', {
    axis: 1,
    tracks: [track()],
    flags: SIDE_V2_GRID_FLAG.explicit,
  }), []);
  // Zero-valued GridLine fields are accepted.
  assert.deepEqual(collectSideRowErrors('gridTracks', {
    axis: 1,
    tracks: [track()],
    columnStart: { kind: 0, value: 0, name: 0 },
  }), []);
});

test('M224 ASV2 validator rejects hostile extension payloads fail-closed', () => {
  const cases = [
    ['removed templateAreas', extRow({ templateAreas: 1 }), /templateAreas is not a declared field/],
    ['removed area', extRow({ area: 1 }), /area is not a declared field/],
    ['unknown autoFlow bits', extRow({
      autoFlow: 0x8,
      columnStart: { kind: 0, value: 0, name: 0 },
      columnEnd: { kind: 0, value: 0, name: 0 },
      rowStart: { kind: 0, value: 0, name: 0 },
      rowEnd: { kind: 0, value: 0, name: 0 },
    }), /autoFlow has unknown bits/],
    ['autoFlow row+column conflict', extRow({ autoFlow: 3 }), /row and column bits together/],
    ['unknown flags bit', extRow({ flags: 2 }), /flags has unknown bits/],
    ['payload without explicit flag', extRow({ flags: 0 }), /flags must set the explicit bit/],
    ['bad grid line kind', extRow({ columnStart: { kind: 5, value: 1, name: 1 } }), /columnStart\.kind/],
    ['auto line with nonzero value', extRow({ rowStart: { kind: 0, value: 1, name: 0 } }), /rowStart auto grid line/],
    ['span zero value', extRow({ rowEnd: { kind: 2, value: 0, name: 0 } }), /rowEnd\.value/],
    ['named line with zero name', extRow({ columnStart: { kind: 3, value: 1, name: 0 } }), /columnStart\.name/],
    ['span named with zero value', extRow({ columnEnd: { kind: 4, value: 0, name: 1 } }), /columnEnd\.value/],
    ['grid line unknown key', extRow({ rowStart: { kind: 0, value: 0, name: 0, extra: 1 } }), /rowStart\.extra is not a declared field/],
    ['autoColumns non-array', extRow({ autoColumns: 5 }), /autoColumns must be an array/],
    ['autoRows invalid track node', extRow({ autoRows: [track({ kind: 99 })] }), /autoRows\[0\]\.kind/],
    ['autoColumns deep nesting', extRow({ autoColumns: [deepTrack(10)] }), /exceeds maximum track nesting depth/],
  ];
  for (const [label, row, pattern] of cases) {
    const errors = collectSideRowErrors('gridTracks', row);
    assert.ok(errors.length > 0, `${label}: rejected`);
    assert.ok(errors.some((error) => pattern.test(error)), `${label}: ${errors.join('; ')} matches ${pattern}`);
  }
  // Cyclic auto track references are rejected without looping.
  const cyclic = track({ kind: SIDE_V2_GRID_TRACK_KIND.minmax });
  cyclic.min = cyclic;
  const cyclicErrors = collectSideRowErrors('gridTracks', extRow({ autoRows: [cyclic] }));
  assert.ok(cyclicErrors.some((error) => error.includes('cyclic')), `cyclic auto track: ${cyclicErrors}`);
});

function deepTrack(depth) {
  let node = track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 10 });
  for (let i = 0; i < depth; i += 1) {
    node = track({
      kind: SIDE_V2_GRID_TRACK_KIND.minmax,
      min: node,
      max: track(),
    });
  }
  return node;
}

test('M224 ASV2 codec round-trips gridTracks extension rows and canonicalizes them', () => {
  const tables = createSideTables();
  tables.gridTracks.push(extRow());
  tables.gridTracks.push({ axis: 1, tracks: [track()], autoFlow: SIDE_V2_GRID_AUTO_FLOW.column, flags: 1 });
  tables.gridTracks.push({ axis: 2, tracks: [track()] });
  const bytes = encodeSideTablesV2(tables);
  const decoded = decodeSideTablesV2(bytes);
  assert.deepEqual(decoded, tables);
  assert.deepEqual(encodeSideTablesV2(decoded), bytes, 'encode/decode fixed point');
  assert.deepEqual(collectSideTablesErrors(decoded), []);
  // Rows differing only in extension payload are distinct and canonically sorted.
  const canonical = canonicalizeSideTables(decoded);
  assert.equal(canonical.gridTracks.length, 3);
  const canonicalBytes = encodeSideTablesV2(decoded, { canonical: true });
  assert.deepEqual(decodeSideTablesV2(canonicalBytes), canonical);
  assert.deepEqual(encodeSideTablesV2(canonical, { canonical: true }), canonicalBytes);

  // Truncated stream inside the extension payload fails closed.
  const truncated = bytes.slice(0, bytes.length - 4);
  assert.throws(() => decodeSideTablesV2(truncated), /truncated stream while reading/);
});

test('M224 ASV2 codec rejects unknown extension bitfields on decode', () => {
  const tables = createSideTables();
  tables.gridTracks.push({ axis: 1, tracks: [track()] });
  const bytes = encodeSideTablesV2(tables);
  // Locate the single gridTracks row: ASV2 = 3-word header + 12 table counts
  // + rows for earlier tables (all empty here) + the gridTracks row.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerWords = 3;
  let cursor = headerWords;
  for (let kind = 0; kind < 7; kind += 1) {
    assert.equal(view.getUint32(cursor * 4, true), 0, 'earlier table empty');
    cursor += 1;
  }
  assert.equal(view.getUint32(cursor * 4, true), 1, 'one gridTracks row');
  cursor += 1;
  // row: axis, tracks(count 1 + node), columnTracks 0, rowTracks 0, autoFlow
  const nodeWords = 6 + 3 + 1 + 1; // fixed fields + 3 presence + tracks/nameIds counts
  const autoFlowWord = cursor + 1 + 1 + nodeWords + 2;
  const patchedAutoFlow = new Uint8Array(bytes);
  new DataView(patchedAutoFlow.buffer).setUint32(autoFlowWord * 4, 0x8, true);
  assert.throws(() => decodeSideTablesV2(patchedAutoFlow), /unknown autoFlow bits/);

  const flagsWord = autoFlowWord + 1 + 12;
  const patchedFlags = new Uint8Array(bytes);
  new DataView(patchedFlags.buffer).setUint32(flagsWord * 4, 0x2, true);
  assert.throws(() => decodeSideTablesV2(patchedFlags), /unknown flags bits/);
});

test('M224 gridTracks extension round-trips ASV2 <-> UST1 with no decode gap', () => {
  const tables = createSideTables();
  tables.gridTracks.push(extRow());
  tables.gridTracks.push({ axis: 1, tracks: [track()], autoFlow: SIDE_V2_GRID_AUTO_FLOW.column, flags: 1 });
  const asv2Bytes = encodeSideTablesV2(tables);
  const stringPools = { gridLineNames: [undefined, 'header', 'line-a'] };
  const ust1Bytes = asv2ToUst1(asv2Bytes, { stringPools });
  const decodedUst1 = decodeUst1(ust1Bytes);
  assert.equal(decodedUst1.directory[7].fieldMaskLo, 0x1f, 'base 0x07 plus derived auto-track bits');
  assert.deepEqual(decodedUst1.tables.gridTracks[1].autoFlow, SIDE_V2_GRID_AUTO_FLOW.column);
  const backBytes = ust1ToAsv2(ust1Bytes, { stringPools });
  assert.deepEqual(decodeSideTablesV2(backBytes), tables, 'UST1 -> ASV2 restores every extension field');
  // Canonical UST1 -> ASV2 preserves the extension rows and canonical ordering.
  const canonicalUst1 = asv2ToUst1(asv2Bytes, { stringPools, canonical: true });
  const canonicalBack = decodeSideTablesV2(ust1ToAsv2(canonicalUst1, { stringPools, canonical: true }));
  assert.equal(canonicalBack.gridTracks.length, 2);
  assert.deepEqual(
    canonicalBack.gridTracks.map((row) => row.autoFlow ?? 0).sort((a, b) => a - b),
    [SIDE_V2_GRID_AUTO_FLOW.column, SIDE_V2_GRID_AUTO_FLOW.row | SIDE_V2_GRID_AUTO_FLOW.dense],
  );
});
