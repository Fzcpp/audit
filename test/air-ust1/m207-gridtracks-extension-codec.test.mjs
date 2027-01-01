/**
 * M207/M224 UST1 gridTracks extension (autoFlow / placement / flags /
 * autoColumns / autoRows).
 *
 * The gridTracks table mask carries base bits 0..2 (autoFlow, placement
 * lines, flags) plus two payload-derived bits: bit3 autoColumns and bit4
 * autoRows. Bits 3/4 are set in every stream exactly when at least one row
 * of the table holds a non-empty list; rows without auto-track payload keep
 * mask 0x07. The extension fields encode as autoFlow, four GridLines, flags,
 * then the auto track lists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_GRID_AUTO_FLOW_COLUMN,
  UST1_GRID_AUTO_FLOW_ROW,
  UST1_GRID_CANONICAL_BASE_FIELD_MASK,
  UST1_GRID_CANONICAL_FIELD_MASK,
  UST1_GRID_EXT_AUTO_COLUMNS,
  UST1_GRID_EXT_AUTO_FLOW,
  UST1_GRID_EXT_AUTO_ROWS,
  UST1_GRID_EXT_FLAGS,
  UST1_GRID_EXT_PLACEMENT,
  UST1_GRID_FLAG_EXPLICIT,
  UST1_GRID_KNOWN_FIELD_MASK,
  UST1_GRID_LINE_AUTO,
  UST1_GRID_LINE_INTEGER,
  UST1_GRID_LINE_NAMED,
  UST1_GRID_LINE_SPAN,
  UST1_GRID_LINE_SPAN_NAMED,
  UST1_GRID_PAYLOAD_FIELD_MASK,
  asv2ToUst1,
  decodeUst1,
  encodeUst1,
  ust1GridTracksFieldMask,
  ust1ToAsv2,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_V2_GRID_TRACK_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  decodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables-codec.mjs';

const GRID_MASK_WORD = 16 + 7 * 6 + 2;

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

function gridRow(overrides = {}) {
  const hasPayload = overrides.autoColumns !== undefined
    || overrides.autoRows !== undefined
    || overrides.autoFlow !== undefined
    || overrides.columnStart !== undefined
    || overrides.columnEnd !== undefined
    || overrides.rowStart !== undefined
    || overrides.rowEnd !== undefined
    || overrides.flags !== undefined;
  return {
    axis: 1,
    tracks: [track()],
    ...(hasPayload ? { flags: UST1_GRID_FLAG_EXPLICIT } : {}),
    ...overrides,
  };
}

function bytesToWords(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Array(bytes.byteLength / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = view.getUint32(i * 4, true) >>> 0;
  return words;
}

function wordsToBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return bytes;
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const word = i >>> 2;
    const byte = word === 14 ? 0 : bytes[i];
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mutateWords(bytes, mutate) {
  const words = bytesToWords(bytes);
  mutate(words);
  const out = wordsToBytes(words);
  if (out.length >= 60) new DataView(out.buffer).setUint32(56, fnv1a32(out), true);
  return out;
}

test('M207 gridTracks extension mask constants', () => {
  assert.equal(UST1_GRID_EXT_AUTO_FLOW, 1);
  assert.equal(UST1_GRID_EXT_PLACEMENT, 2);
  assert.equal(UST1_GRID_EXT_FLAGS, 4);
  assert.equal(UST1_GRID_EXT_AUTO_COLUMNS, 8);
  assert.equal(UST1_GRID_EXT_AUTO_ROWS, 16);
  assert.equal(UST1_GRID_KNOWN_FIELD_MASK, 0x1f);
  assert.equal(UST1_GRID_CANONICAL_BASE_FIELD_MASK, 0x07);
  assert.equal(UST1_GRID_CANONICAL_FIELD_MASK, 0x07);
  assert.equal(UST1_GRID_PAYLOAD_FIELD_MASK, 0x18);
  assert.equal(UST1_GRID_LINE_AUTO, 0);
  assert.equal(UST1_GRID_LINE_INTEGER, 1);
  assert.equal(UST1_GRID_LINE_SPAN, 2);
  assert.equal(UST1_GRID_LINE_NAMED, 3);
  assert.equal(UST1_GRID_LINE_SPAN_NAMED, 4);
});

test('M207 autoColumns/autoRows round-trip with payload-derived mask bits', () => {
  const cases = [
    ['none', {}, 0x07],
    ['columns', { autoColumns: [track()] }, 0x07 | 0x08],
    ['rows', { autoRows: [track(), track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 40 })] }, 0x07 | 0x10],
    ['both', { autoColumns: [track()], autoRows: [track()] }, 0x1f],
  ];
  for (const [label, ext, mask] of cases) {
    const tables = createSideTables();
    tables.gridTracks.push(gridRow(ext));
    assert.equal(ust1GridTracksFieldMask(tables.gridTracks), mask, `${label}: derived mask`);
    const bytes = encodeUst1({ tables });
    const decoded = decodeUst1(bytes);
    assert.equal(decoded.directory[7].fieldMaskLo, mask, `${label}: directory mask`);
    assert.equal(decoded.directory[7].fieldMaskHi, 0);
    const row = decoded.tables.gridTracks[0];
    if (ext.autoColumns) {
      assert.equal(row.autoColumns.length, ext.autoColumns.length, `${label}: autoColumns length`);
      assert.equal(row.autoColumns[0].kind, ext.autoColumns[0].kind);
      assert.equal(row.autoColumns[0].value, ext.autoColumns[0].value);
    }
    if (ext.autoRows) {
      assert.equal(row.autoRows.length, ext.autoRows.length, `${label}: autoRows length`);
      const last = ext.autoRows.length - 1;
      assert.equal(row.autoRows[last].kind, ext.autoRows[last].kind);
      assert.equal(row.autoRows[last].value, ext.autoRows[last].value);
    }
    if (!ext.autoColumns && !ext.autoRows) {
      assert.deepEqual(Object.keys(row).sort(), ['axis', 'tracks'], `${label}: base row shape`);
    }
    // decode -> encode fixed point and canonical form keep the derived mask
    assert.deepEqual(encodeUst1(decoded), bytes, `${label}: re-encode fixed point`);
    const canonicalBytes = encodeUst1({ tables }, { canonical: true });
    const canonical = decodeUst1(canonicalBytes);
    assert.equal(canonical.directory[7].fieldMaskLo, mask, `${label}: canonical mask`);
    assert.equal(canonicalBytes.length, bytes.length, `${label}: canonical bytes keep the same size`);
    assert.deepEqual(encodeUst1(canonical, { canonical: true }), canonicalBytes, `${label}: canonical fixed point`);
  }
});

test('M207 table with a payload row keeps empty auto lists on sibling rows', () => {
  const tables = createSideTables();
  tables.gridTracks.push(gridRow({ autoColumns: [track()] }));
  tables.gridTracks.push(gridRow({ axis: 2, tracks: [track({ kind: SIDE_V2_GRID_TRACK_KIND.fr, value: 1 })] }));
  assert.equal(ust1GridTracksFieldMask(tables.gridTracks), 0x07 | 0x08);
  const bytes = encodeUst1({ tables });
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.directory[7].fieldMaskLo, 0x07 | 0x08);
  assert.equal(decoded.tables.gridTracks[0].autoColumns.length, 1);
  assert.equal((decoded.tables.gridTracks[1].autoColumns || []).length, 0, 'sibling row encodes a zero-count list');
  assert.equal((decoded.tables.gridTracks[1].autoRows || []).length, 0);
  assert.deepEqual(encodeUst1(decoded), bytes);
  assert.ok(decodeUst1(encodeUst1({ tables }, { canonical: true })).directory[7].fieldMaskLo === (0x07 | 0x08));
});

test('M207 auto track StringIds remap in canonical form and auto payload keeps row identity', () => {
  const namedTrack = (id) => track({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, nameIds: [id] });
  const tables = createSideTables();
  tables.gridTracks.push(gridRow({ autoColumns: [namedTrack(1)] })); // zeta -> canonical 2
  tables.gridTracks.push(gridRow({ autoRows: [namedTrack(2)] })); // alpha -> canonical 1
  const strings = ['zeta', 'alpha'];
  const decoded = decodeUst1(encodeUst1({ tables, strings }));
  assert.equal(decoded.tables.gridTracks.length, 2, 'rows differing only in auto payload are not deduplicated');
  assert.equal(decoded.directory[7].fieldMaskLo, 0x1f);

  const canonical = decodeUst1(encodeUst1({ tables, strings }, { canonical: true }));
  assert.deepEqual(canonical.strings, ['alpha', 'zeta']);
  assert.equal(canonical.directory[7].fieldMaskLo, 0x1f);
  const colRow = canonical.tables.gridTracks.find((row) => row.autoColumns.length === 1);
  const rowRow = canonical.tables.gridTracks.find((row) => row.autoRows.length === 1);
  assert.ok(colRow && rowRow);
  assert.equal(canonical.strings[colRow.autoColumns[0].nameIds[0] - 1], 'zeta');
  assert.equal(canonical.strings[rowRow.autoRows[0].nameIds[0] - 1], 'alpha');
});

test('M207 duplicate detection distinguishes rows by auto payload', () => {
  const tables = createSideTables();
  tables.gridTracks.push(gridRow({ autoColumns: [track()] }));
  tables.gridTracks.push(gridRow({ autoRows: [track()] }));
  // Same base row, different auto payload -> not duplicates.
  assert.equal(decodeUst1(encodeUst1({ tables })).tables.gridTracks.length, 2);
  // Exact duplicate -> rejected.
  const dup = createSideTables();
  dup.gridTracks.push(gridRow({ autoColumns: [track()] }));
  dup.gridTracks.push(gridRow({ autoColumns: [track()] }));
  assert.throws(() => encodeUst1({ tables: dup }), /table gridTracks row 1 duplicates an earlier row/);
  // Rows identical except autoColumns payload -> kept as distinct canonical rows.
  const distinct = createSideTables();
  distinct.gridTracks.push(gridRow({ autoColumns: [track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 20 })] }));
  distinct.gridTracks.push(gridRow({ autoColumns: [track({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 40 })] }));
  const canonical = decodeUst1(encodeUst1({ tables: distinct }, { canonical: true }));
  assert.equal(canonical.tables.gridTracks.length, 2);
  assert.deepEqual(
    canonical.tables.gridTracks.map((row) => row.autoColumns[0].value).sort((a, b) => a - b),
    [20, 40],
  );
});

test('M207 auto track validation fails closed', () => {
  const expectEncodeError = (row, pattern, strings) => {
    const tables = createSideTables();
    tables.gridTracks.push(row);
    assert.throws(() => encodeUst1({ tables, strings }), pattern);
  };
  expectEncodeError(
    gridRow({ autoColumns: [track({ kind: 99 })] }),
    /gridTracks\.autoColumns/,
  );
  expectEncodeError(
    gridRow({ autoRows: [track({ kind: SIDE_V2_GRID_TRACK_KIND.repeat, countKind: 1, count: 0 })] }),
    /gridTracks\.autoRows/,
  );
  expectEncodeError(
    { axis: 1, tracks: [track()], autoRows: [track()], flags: 0 }, // payload without explicit flag
    /gridTracks\.flags/,
  );
  expectEncodeError(
    gridRow({ autoColumns: 5 }),
    /must be an array of track nodes/,
  );
  expectEncodeError(
    gridRow({ autoColumns: [track({ nameIds: [1] })] }),
    /gridTracks\.autoColumns/,
  );
  expectEncodeError(
    gridRow({ autoColumns: [track({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, nameIds: [2] })], }),
    /gridTracks\.autoColumns/,
    ['only-one'],
  );
  expectEncodeError(
    { axis: 1, tracks: [track()], bogus: 1 },
    /unknown field/,
  );
});

test('M207 payload-derived mask bits reject mismatched streams fail-closed', () => {
  const emptyBytes = encodeUst1({ tables: createSideTables() });
  assert.equal(decodeUst1(emptyBytes).directory[7].fieldMaskLo, 0x07);

  // bit3 set on an empty gridTracks table (non-canonical stream): reject.
  const badNc = mutateWords(emptyBytes, (w) => { w[GRID_MASK_WORD] = 0x07 | 0x08; });
  assert.throws(
    () => decodeUst1(badNc),
    /table 7 field mask 0x000000000000000f is not canonical/,
  );
  // bit4 set on a canonical empty table: reject.
  const canonicalEmpty = encodeUst1({ tables: createSideTables() }, { canonical: true });
  assert.equal(decodeUst1(canonicalEmpty).header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 1);
  const badCanon = mutateWords(canonicalEmpty, (w) => { w[GRID_MASK_WORD] = 0x07 | 0x10; });
  assert.throws(
    () => decodeUst1(badCanon),
    /table 7 field mask 0x0000000000000017 is not canonical/,
  );
  // canonical gridTracks mask missing base bits: reject.
  const badBase = mutateWords(canonicalEmpty, (w) => { w[GRID_MASK_WORD] = 0x03; });
  assert.throws(
    () => decodeUst1(badBase),
    /table 7 field mask 0x0000000000000003 is not canonical/,
  );
  // unknown bit7: unknown field mask class.
  const badUnknown = mutateWords(emptyBytes, (w) => { w[GRID_MASK_WORD] = 0x80; });
  assert.throws(() => decodeUst1(badUnknown), /table 7 field mask 0x0000000000000080 has unknown bits/);
  // legacy subset masks for bits 0..2 stay accepted in non-canonical streams.
  const subset = mutateWords(emptyBytes, (w) => { w[GRID_MASK_WORD] = 0x01; });
  assert.equal(decodeUst1(subset).directory[7].fieldMaskLo, 0x01);
});

test('M224 ASV2 translator round-trips extended rows and rejects removed fields', () => {
  const tables = createSideTables();
  tables.gridTracks.push(gridRow({
    autoFlow: UST1_GRID_AUTO_FLOW_COLUMN,
    autoColumns: [track()],
    columnStart: { kind: UST1_GRID_LINE_NAMED, value: 1, name: 1 },
    flags: UST1_GRID_FLAG_EXPLICIT,
  }));
  const stringPools = { gridLineNames: { 1: 'main' } };
  const bytes = asv2ToUst1(tables, { stringPools });
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.directory[7].fieldMaskLo, 0x07 | 0x08);
  assert.deepEqual(decoded.strings, ['main']);
  assert.equal(decoded.tables.gridTracks[0].autoFlow, UST1_GRID_AUTO_FLOW_COLUMN);
  assert.equal(decoded.tables.gridTracks[0].autoColumns.length, 1);
  assert.deepEqual(decoded.tables.gridTracks[0].columnStart, { kind: 3, value: 1, name: 1 });
  const back = ust1ToAsv2(decoded, { stringPools });
  assert.deepEqual(decodeSideTablesV2(back).gridTracks, tables.gridTracks);

  // Deleted templateAreas/area wire fields fail closed as unknown ASV2 fields.
  const withAreas = createSideTables();
  withAreas.gridTracks.push(gridRow({ templateAreas: 1, flags: 3 }));
  assert.throws(
    () => asv2ToUst1(withAreas, { stringPools }),
    /templateAreas is not a declared field/,
  );
  const withArea = createSideTables();
  withArea.gridTracks.push(gridRow({ area: 1 }));
  assert.throws(
    () => asv2ToUst1(withArea, { stringPools }),
    /area is not a declared field/,
  );
  // Explicit AUTO_FLOW_ROW round-trips through the 0x07 base mask unchanged.
  const base = createSideTables();
  base.gridTracks.push(gridRow({ autoFlow: UST1_GRID_AUTO_FLOW_ROW }));
  assert.equal(ust1GridTracksFieldMask(base.gridTracks), 0x07);
  assert.equal(decodeUst1(encodeUst1({ tables: base })).tables.gridTracks[0].autoFlow, UST1_GRID_AUTO_FLOW_ROW);
});
