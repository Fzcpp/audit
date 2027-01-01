import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SIDE_V2_GRADIENT_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  STYLE_KERNEL_SCT1_HEADER_BYTES,
  STYLE_KERNEL_SCT1_ROW_BYTES,
  STYLE_KERNEL_SCX1_HEADER_BYTES,
  STYLE_KERNEL_SCX1_ROW_BYTES,
  STYLE_KERNEL_SCX1_STRIDE_U32,
  STYLE_KERNEL_SCR1_ENTRY_BYTES,
  STYLE_KERNEL_SCR1_HEADER_BYTES,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_VERSION,
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  decodeSct1ContentTable,
  decodeSideTables,
  decodeStyleCustomPropsTable,
  decodeStyleExtrasTable,
  decodeUst1SideTables,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';

function len(value, unit) {
  return { value, unit };
}

function gradientRow(overrides = {}) {
  return {
    kind: SIDE_V2_GRADIENT_KIND.linear,
    angle: len(90, 1),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: len(0, 0), y: len(0, 0) },
    shape: 0,
    sizeKind: 0,
    sizeX: len(0, 0),
    sizeY: len(0, 0),
    stops: [
      { offset: len(0, 2), color: [1, 0, 0, 1] },
      { offset: len(100, 2), color: [0, 0, 1, 1] },
    ],
    ...overrides,
  };
}

function encodeUst1Fixture(gradientKind) {
  const tables = createSideTables();
  tables.gradients.push(gradientRow({ kind: gradientKind }));
  return encodeUst1({ tables, strings: [], styleCount: 0 }, { canonical: false });
}

function emptySst1Fixture() {
  const poolCountOffset = 4 + 4 + 4 + STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  const bytes = new Uint8Array(poolCountOffset + 4 + STYLE_KERNEL_SST1_STRING_POOL_COUNT * 4);
  bytes.set([0x53, 0x53, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, STYLE_KERNEL_SST1_VERSION, true);
  view.setUint32(8, STYLE_KERNEL_SIDE_TABLE_COUNT, true);
  view.setUint32(poolCountOffset, STYLE_KERNEL_SST1_STRING_POOL_COUNT, true);
  return bytes;
}

function sct1Fixture(textChar) {
  const poolBytes = 4 + 1;
  const bytes = new Uint8Array(STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes + STYLE_KERNEL_SCT1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 1, true);
  view.setUint32(16, poolBytes, true);
  view.setUint32(20, 0, true);
  view.setUint32(STYLE_KERNEL_SCT1_HEADER_BYTES, 1, true);
  bytes[STYLE_KERNEL_SCT1_HEADER_BYTES + 4] = textChar;
  const rowOffset = STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes;
  view.setUint32(rowOffset, 1, true);
  view.setUint32(rowOffset + 4, 1, true);
  view.setUint32(rowOffset + 8, 1, true);
  view.setUint32(rowOffset + 12, 0, true);
  return bytes;
}

function scx1Fixture(wordSpacingValue) {
  const bytes = new Uint8Array(STYLE_KERNEL_SCX1_HEADER_BYTES + STYLE_KERNEL_SCX1_ROW_BYTES);
  bytes.set([0x53, 0x43, 0x58, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 0, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  view.setFloat32(STYLE_KERNEL_SCX1_HEADER_BYTES + 6 * 4, wordSpacingValue, true);
  view.setUint32(STYLE_KERNEL_SCX1_HEADER_BYTES + (STYLE_KERNEL_SCX1_STRIDE_U32 - 1) * 4, 0, true);
  return bytes;
}

function scr1Fixture(valueText) {
  const nameBytes = ['--x'];
  const valueBytes = [valueText];
  const poolBytes = (4 + nameBytes[0].length) + (4 + valueBytes[0].length);
  const bytes = new Uint8Array(STYLE_KERNEL_SCR1_HEADER_BYTES + STYLE_KERNEL_SCR1_ENTRY_BYTES + poolBytes);
  bytes.set([0x53, 0x43, 0x52, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, 2, true);
  view.setUint32(16, poolBytes, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES, 0, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 4, 1, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 8, 2, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 12, 0, true);
  view.setUint32(STYLE_KERNEL_SCR1_HEADER_BYTES + 16, 0, true);
  let offset = STYLE_KERNEL_SCR1_HEADER_BYTES + STYLE_KERNEL_SCR1_ENTRY_BYTES;
  view.setUint32(offset, nameBytes[0].length, true);
  offset += 4;
  for (let i = 0; i < nameBytes[0].length; i += 1) bytes[offset + i] = nameBytes[0].charCodeAt(i);
  offset += nameBytes[0].length;
  view.setUint32(offset, valueBytes[0].length, true);
  offset += 4;
  for (let i = 0; i < valueBytes[0].length; i += 1) bytes[offset + i] = valueBytes[0].charCodeAt(i);
  return bytes;
}

test('side codec memo: repeated UST1 decodes are deep-equal and isolated from caller mutation', () => {
  const bytes = encodeUst1Fixture(SIDE_V2_GRADIENT_KIND.linear);
  const first = decodeSideTables(bytes);
  const firstDirect = decodeUst1SideTables(bytes);
  assert.deepEqual(firstDirect, first);
  assert.equal(first.gradients.length, 1);
  assert.deepEqual(first.gradients[0].stops[0].color, [1, 0, 0, 1]);

  first.gradients[0].stops[0].color[0] = 99;
  first.gradients[0].stops.push({ offset: len(0, 0), color: [0, 0, 0, 0] });
  first.gradients.push(gradientRow());
  first.resources.push('mutated');
  first.gradients[0].angle.value = -1;

  const second = decodeSideTables(bytes);
  const secondDirect = decodeUst1SideTables(bytes);
  assert.deepEqual(second, decodeSideTables(bytes.slice()));
  assert.deepEqual(secondDirect, second);
  assert.deepEqual(second.gradients[0].stops[0].color, [1, 0, 0, 1]);
  assert.equal(second.gradients[0].stops.length, 2);
  assert.equal(second.gradients.length, 1);
  assert.deepEqual(second.resources, []);
  assert.equal(second.gradients[0].angle.value, 90);
});

test('side codec memo: in-place UST1 byte update invalidates the cached decode', () => {
  const bytes = encodeUst1Fixture(SIDE_V2_GRADIENT_KIND.linear);
  const before = decodeSideTables(bytes);
  assert.equal(before.gradients[0].kind, SIDE_V2_GRADIENT_KIND.linear);

  const updated = encodeUst1Fixture(SIDE_V2_GRADIENT_KIND.radial);
  assert.equal(updated.length, bytes.length, 'fixture byte length must stay stable for the in-place rewrite');
  bytes.set(updated);

  const after = decodeSideTables(bytes);
  assert.equal(after.gradients[0].kind, SIDE_V2_GRADIENT_KIND.radial);
  assert.deepEqual(after, decodeSideTables(updated.slice()));
  assert.notDeepEqual(after, before);
});

test('side codec memo: SST1 repeated decode is isolated and in-place header corruption is not served from cache', () => {
  const bytes = emptySst1Fixture();
  const first = decodeSideTables(bytes);
  const second = decodeSideTables(bytes);
  assert.deepEqual(second, first);
  assert.deepEqual(second, decodeSideTables(bytes.slice()));
  first.resources.push('mutated');
  assert.deepEqual(decodeSideTables(bytes).resources, []);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 1, true);
  assert.throws(
    () => decodeSideTables(bytes),
    (err) => err && err.name === 'StyleKernelError' && err.code === 'STYLE_KERNEL_SST1_INVALID',
  );
});

test('side codec memo: SCT1 repeated decode is isolated and reflects in-place byte edits', () => {
  const bytes = sct1Fixture(0x61);
  const first = decodeSct1ContentTable(bytes);
  assert.deepEqual(first.rows, [{ kind: 'string', raw: 'a', text: 'a', unsupported: [] }]);
  assert.deepEqual(decodeSct1ContentTable(bytes), first);

  first.rows[0].unsupported.push('attr');
  first.rows[0].text = 'mutated';
  first.rows.push(null);
  const second = decodeSct1ContentTable(bytes);
  assert.deepEqual(second.rows, [{ kind: 'string', raw: 'a', text: 'a', unsupported: [] }]);

  const poolCharOffset = STYLE_KERNEL_SCT1_HEADER_BYTES + 4;
  bytes[poolCharOffset] = 0x62;
  const updated = decodeSct1ContentTable(bytes);
  assert.deepEqual(updated.rows, [{ kind: 'string', raw: 'b', text: 'b', unsupported: [] }]);
  assert.deepEqual(updated, decodeSct1ContentTable(bytes.slice()));
});

test('side codec memo: SCX1 repeated decode keeps frozen rows shared and reflects in-place edits', () => {
  const bytes = scx1Fixture(1.5);
  const first = decodeStyleExtrasTable(bytes);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].wordSpacingValue, 1.5);
  assert.equal(Object.isFrozen(first.rows[0]), true);

  first.rows = null;
  first.strings = null;
  first.version = 99;
  const second = decodeStyleExtrasTable(bytes);
  assert.equal(second.rows.length, 1);
  assert.equal(second.rows[0].wordSpacingValue, 1.5);
  assert.equal(second.version, 1);
  assert.equal(second.strings.length, 1);
  assert.deepEqual(second.rows, decodeStyleExtrasTable(bytes.slice()).rows);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setFloat32(STYLE_KERNEL_SCX1_HEADER_BYTES + 6 * 4, 12.5, true);
  const updated = decodeStyleExtrasTable(bytes);
  assert.equal(updated.rows[0].wordSpacingValue, 12.5);
  assert.deepEqual(updated.rows, decodeStyleExtrasTable(bytes.slice()).rows);
});

test('side codec memo: SCR1 repeated decode returns fresh row maps and respects expectedNodeCount variants', () => {
  const bytes = scr1Fixture('red');
  const first = decodeStyleCustomPropsTable(bytes, 1);
  assert.equal(first.byRow.get(0).get('--x'), 'red');
  first.byRow.get(0).set('--x', 'mutated');
  first.byRow.set(9, new Map([['--y', 'z']]));
  first.version = 99;

  const second = decodeStyleCustomPropsTable(bytes, 1);
  assert.equal(second.byRow.get(0).get('--x'), 'red');
  assert.equal(second.byRow.has(9), false);
  assert.equal(second.strings[1], '--x');
  assert.equal(second.entries[0].name, '--x');
  assert.equal(second.version, 1);
  assert.equal(Object.isFrozen(first.strings), true);
  assert.throws(
    () => decodeStyleCustomPropsTable(bytes, 0),
    (err) => err && err.name === 'StyleKernelError' && err.code === 'STYLE_KERNEL_SCR1_INVALID',
  );
  assert.equal(decodeStyleCustomPropsTable(bytes).byRow.get(0).get('--x'), 'red');

  const valueOffset = STYLE_KERNEL_SCR1_HEADER_BYTES + STYLE_KERNEL_SCR1_ENTRY_BYTES + 4 + 3 + 4;
  bytes[valueOffset] = 0x62;
  const updated = decodeStyleCustomPropsTable(bytes, 1);
  assert.equal(updated.byRow.get(0).get('--x'), 'bed');
  assert.deepEqual(updated.byRow, decodeStyleCustomPropsTable(bytes.slice(), 1).byRow);
});
