/**
 * M112 SCX1 (48-word computed extras) and SCR1 (5-word raw custom properties)
 * canonical decoders + session table readers.
 *
 * Synthetic byte-level tests that mirror the Rust producer
 * (`crates/audit-style-kernel/src/computed_extras.rs`): exact 24-byte SCX1
 * header / packed pool / align4 rows (192 B stride) and 20-byte SCR1 header /
 * fixed 20-byte entries / trailing packed pool, including non-ASCII strings,
 * string interning, multiple rows, empty tables, and strict corruption
 * negatives (bad magic/version, truncated pool, bad string ids, non `--`
 * names, wrong lengths, nonzero padding/reserved words, non-finite f32,
 * out-of-range enums/colors, invalid UTF-8, partial export surfaces).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_KERNEL_CUSTOM_PROPS_EXPORTS,
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_EXTRAS_EXPORTS,
  STYLE_KERNEL_SCX1_FLAG,
  STYLE_KERNEL_SCX1_HEADER_BYTES,
  STYLE_KERNEL_SCX1_MAGIC,
  STYLE_KERNEL_SCX1_ROW_BYTES,
  STYLE_KERNEL_SCX1_STRIDE_U32,
  STYLE_KERNEL_SCX1_VERSION,
  STYLE_KERNEL_SCR1_ENTRY_BYTES,
  STYLE_KERNEL_SCR1_HEADER_BYTES,
  STYLE_KERNEL_SCR1_MAGIC,
  STYLE_KERNEL_SCR1_STRIDE_U32,
  STYLE_KERNEL_SCR1_VERSION,
  StyleKernelError,
  decodeStyleCustomPropsTable,
  decodeStyleExtrasTable,
  inspectStyleKernelCustomPropsExports,
  inspectStyleKernelExtrasExports,
  readStyleKernelCustomPropsTable,
  readStyleKernelExtrasTable,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';

const SCX1_MAGIC_U32 = 0x31584353;
const SCR1_MAGIC_U32 = 0x31524353;

const UTF8 = new TextEncoder();

function f32Word(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return new DataView(buf).getUint32(0, true);
}

function align4(value) {
  return (value + 3) & ~3;
}

// ---------------------------------------------------------------------------
// Synthetic SCX1 encoder (mirrors computed_extras.rs encode_scx1_table)
// ---------------------------------------------------------------------------

function encodeScx1(spec) {
  const rows = spec.rows || [];
  const pool = [];
  const index = new Map();
  const intern = (value) => {
    if (value === '' || value === undefined || value === null) return 0;
    if (index.has(value)) return index.get(value);
    pool.push(value);
    index.set(value, pool.length);
    return pool.length;
  };
  const encodedRows = rows.map((row) => {
    const w = new Array(STYLE_KERNEL_SCX1_STRIDE_U32).fill(0);
    w[0] = row.flags || 0;
    w[1] = row.cursorCode === undefined ? 1 : row.cursorCode;
    w[2] = intern(row.cursorUrlPrefix || '');
    w[3] = row.directionCode || 0;
    w[4] = row.writingModeCode || 0;
    w[5] = row.wordSpacingKind || 0;
    w[6] = f32Word(row.wordSpacingValue || 0);
    w[7] = f32Word(row.outlineWidthPx === undefined ? 3 : row.outlineWidthPx);
    w[8] = f32Word(row.outlineOffsetPx || 0);
    const oc = row.outlineColor || { r: 0, g: 0, b: 0, a: 0 };
    w[9] = oc.r;
    w[10] = oc.g;
    w[11] = oc.b;
    w[12] = oc.a;
    w[13] = row.outlineColorMode === undefined ? 1 : row.outlineColorMode;
    w[14] = row.translateKind || 0;
    w[15] = f32Word(row.translateX || 0);
    w[16] = f32Word(row.translateY || 0);
    w[17] = f32Word(row.translateZ || 0);
    w[18] = row.reserved18 || 0;
    w[19] = intern(row.translateRaw || '');
    w[20] = row.rotateKind || 0;
    w[21] = f32Word(row.rotateDeg || 0);
    w[22] = row.reserved22 || 0;
    w[23] = intern(row.rotateRaw || '');
    w[24] = row.scaleKind || 0;
    w[25] = f32Word(row.scaleX === undefined ? 1 : row.scaleX);
    w[26] = f32Word(row.scaleY === undefined ? 1 : row.scaleY);
    w[27] = intern(row.scaleRaw || '');
    w[28] = f32Word(row.scaleZ === undefined ? 1 : row.scaleZ);
    w[29] = row.perspectiveKind || 0;
    w[30] = f32Word(row.perspectivePx || 0);
    w[31] = intern(row.perspectiveRaw || '');
    const math = row.math || [];
    for (let i = 0; i < 10; i += 1) w[32 + i] = intern(math[i] || '');
    const margins = row.origMarginPx || [0, 0, 0, 0];
    w[42] = f32Word(margins[0]);
    w[43] = f32Word(margins[1]);
    w[44] = f32Word(margins[2]);
    w[45] = f32Word(margins[3]);
    w[46] = row.marginAutoMask || 0;
    w[47] = row.reserved47 || 0;
    return w;
  });
  const stringBytes = pool.map((s) => UTF8.encode(s));
  let poolBytes = 0;
  for (const b of stringBytes) poolBytes += 4 + b.length;
  const rowsOffset = STYLE_KERNEL_SCX1_HEADER_BYTES + align4(poolBytes);
  const total = rowsOffset + encodedRows.length * STYLE_KERNEL_SCX1_ROW_BYTES;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, spec.magic === undefined ? SCX1_MAGIC_U32 : spec.magic, true);
  dv.setUint32(4, spec.version === undefined ? STYLE_KERNEL_SCX1_VERSION : spec.version, true);
  dv.setUint32(8, spec.nodeCount === undefined ? encodedRows.length : spec.nodeCount, true);
  dv.setUint32(12, spec.stringCount === undefined ? pool.length : spec.stringCount, true);
  dv.setUint32(16, spec.poolBytes === undefined ? poolBytes : spec.poolBytes, true);
  dv.setUint32(20, spec.flags === undefined ? 0 : spec.flags, true);
  let offset = STYLE_KERNEL_SCX1_HEADER_BYTES;
  for (const b of stringBytes) {
    dv.setUint32(offset, b.length, true);
    offset += 4;
    out.set(b, offset);
    offset += b.length;
  }
  if (spec.padding !== undefined) {
    out[offset] = spec.padding;
  }
  offset = rowsOffset;
  for (const row of encodedRows) {
    for (let i = 0; i < STYLE_KERNEL_SCX1_STRIDE_U32; i += 1) {
      dv.setUint32(offset + i * 4, row[i] >>> 0, true);
    }
    offset += STYLE_KERNEL_SCX1_ROW_BYTES;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Synthetic SCR1 encoder (mirrors computed_extras.rs encode_scr1_table)
// ---------------------------------------------------------------------------

function encodeScr1(spec) {
  const entries = spec.entries || [];
  const pool = [];
  const index = new Map();
  const intern = (value) => {
    if (value === '' || value === undefined || value === null) return 0;
    if (index.has(value)) return index.get(value);
    pool.push(value);
    index.set(value, pool.length);
    return pool.length;
  };
  const records = entries.map((entry) => {
    const nameId = entry.nameId !== undefined ? entry.nameId : intern(entry.name);
    const valueId = entry.valueId !== undefined ? entry.valueId : intern(entry.value);
    return [
      entry.rowIndex,
      nameId,
      valueId,
      entry.flags === undefined ? 0 : entry.flags,
      entry.reserved === undefined ? 0 : entry.reserved,
    ];
  });
  const stringBytes = pool.map((s) => UTF8.encode(s));
  let poolBytes = 0;
  for (const b of stringBytes) poolBytes += 4 + b.length;
  const poolOffset = STYLE_KERNEL_SCR1_HEADER_BYTES + records.length * STYLE_KERNEL_SCR1_ENTRY_BYTES;
  const total = poolOffset + poolBytes;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, spec.magic === undefined ? SCR1_MAGIC_U32 : spec.magic, true);
  dv.setUint32(4, spec.version === undefined ? STYLE_KERNEL_SCR1_VERSION : spec.version, true);
  dv.setUint32(8, spec.entryCount === undefined ? records.length : spec.entryCount, true);
  dv.setUint32(12, spec.stringCount === undefined ? pool.length : spec.stringCount, true);
  dv.setUint32(16, spec.poolBytes === undefined ? poolBytes : spec.poolBytes, true);
  let offset = STYLE_KERNEL_SCR1_HEADER_BYTES;
  for (const rec of records) {
    for (let i = 0; i < STYLE_KERNEL_SCR1_STRIDE_U32; i += 1) {
      dv.setUint32(offset + i * 4, rec[i] >>> 0, true);
    }
    offset += STYLE_KERNEL_SCR1_ENTRY_BYTES;
  }
  for (const b of stringBytes) {
    dv.setUint32(offset, b.length, true);
    offset += 4;
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

function hasScx1Error(reason) {
  return (err) => {
    if (!(err instanceof StyleKernelError)) return false;
    if (err.code !== STYLE_KERNEL_ERROR.SCX1_INVALID) return false;
    if (reason !== undefined && err.details.reason !== reason) return false;
    return true;
  };
}

function hasScr1Error(reason) {
  return (err) => {
    if (!(err instanceof StyleKernelError)) return false;
    if (err.code !== STYLE_KERNEL_ERROR.SCR1_INVALID) return false;
    if (reason !== undefined && err.details.reason !== reason) return false;
    return true;
  };
}

// ---------------------------------------------------------------------------
// 1. SCX1 valid decode
// ---------------------------------------------------------------------------

test('SCX1 decoder: exact header/pool/rows decode with all 48-word channels, interning and non-ASCII strings', () => {
  const bytes = encodeScx1({
    rows: [
      {
        flags: STYLE_KERNEL_SCX1_FLAG.TRANSLATE_RAW | STYLE_KERNEL_SCX1_FLAG.OUTLINE_COLOR_SPECIFIED
          | STYLE_KERNEL_SCX1_FLAG.OUTLINE_WIDTH_SPECIFIED,
        cursorCode: 6,
        cursorUrlPrefix: '',
        directionCode: 2,
        writingModeCode: 2,
        wordSpacingKind: 1,
        wordSpacingValue: 5,
        outlineWidthPx: 2,
        outlineOffsetPx: 4,
        outlineColor: { r: 10, g: 20, b: 30, a: 255 },
        outlineColorMode: 0,
        translateKind: 0,
        translateRaw: 'translate(50%, 10px)',
        rotateKind: 1,
        rotateDeg: 45,
        scaleKind: 2,
        scaleX: 2,
        scaleY: 3,
        scaleZ: 1,
        perspectiveKind: 1,
        perspectivePx: 100,
        math: ['min(20px, 50%)', '', '', '', '', '', '', '', '', 'calc(10px + 5px)'],
        origMarginPx: [7, 0, 3, 0],
        marginAutoMask: 2,
      },
      {
        flags: STYLE_KERNEL_SCX1_FLAG.ROTATE_RAW | STYLE_KERNEL_SCX1_FLAG.SCALE_RAW
          | STYLE_KERNEL_SCX1_FLAG.PERSPECTIVE_RAW,
        cursorCode: 33,
        cursorUrlPrefix: 'url(cur.png), ',
        directionCode: 0,
        writingModeCode: 5,
        wordSpacingKind: 2,
        wordSpacingValue: 12.5,
        outlineWidthPx: 3,
        outlineOffsetPx: -2,
        outlineColor: { r: 0, g: 0, b: 0, a: 0 },
        outlineColorMode: 1,
        translateKind: 2,
        translateX: -4,
        translateY: 8,
        translateZ: 16,
        rotateRaw: 'rotate3d(1, 1, 0, 30deg)',
        scaleRaw: 'scale(150%, 2)',
        perspectiveRaw: 'calc(10px * 2)',
        math: ['clamp(10px, 50%, 200px)', '', '', '', '', '', '', '', '', ''],
        origMarginPx: [0, 0, 0, 0],
        marginAutoMask: 0,
      },
    ],
  });
  assert.equal(bytes.length, STYLE_KERNEL_SCX1_HEADER_BYTES + align4(bytes.length - STYLE_KERNEL_SCX1_HEADER_BYTES - 2 * STYLE_KERNEL_SCX1_ROW_BYTES) + 2 * STYLE_KERNEL_SCX1_ROW_BYTES);
  const decoded = decodeStyleExtrasTable(bytes);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.nodeCount, 2);
  assert.equal(decoded.rows.length, 2);
  assert.equal(decoded.stringCount, 8);
  assert.equal(decoded.strings[0], '', 'string id 0 is the empty string');
  assert.equal(decoded.strings[1], 'translate(50%, 10px)');
  assert.equal(decoded.strings[2], 'min(20px, 50%)');
  assert.equal(decoded.strings[3], 'calc(10px + 5px)');
  assert.equal(decoded.strings[4], 'url(cur.png), ');
  assert.equal(decoded.strings[5], 'rotate3d(1, 1, 0, 30deg)');
  assert.equal(decoded.strings[6], 'scale(150%, 2)');
  assert.equal(decoded.strings[7], 'calc(10px * 2)');
  assert.equal(decoded.strings[8], 'clamp(10px, 50%, 200px)');

  const r0 = decoded.rows[0];
  assert.equal(r0.flags, 0x31);
  assert.equal(r0.translateRaw, true);
  assert.equal(r0.rotateRaw, false);
  assert.equal(r0.scaleRaw, false);
  assert.equal(r0.perspectiveRaw, false);
  assert.equal(r0.outlineColorSpecified, true);
  assert.equal(r0.outlineWidthSpecified, true);
  assert.equal(r0.cursorCode, 6);
  assert.equal(r0.cursorKeyword, 'pointer');
  assert.equal(r0.cursorUrlPrefix, '');
  assert.equal(r0.cursor, 'pointer');
  assert.equal(r0.directionCode, 2);
  assert.equal(r0.direction, 'rtl');
  assert.equal(r0.writingModeCode, 2);
  assert.equal(r0.writingMode, 'vertical-rl');
  assert.equal(r0.wordSpacingKind, 1);
  assert.equal(r0.wordSpacingKindName, 'px');
  assert.equal(r0.wordSpacingValue, 5);
  assert.equal(r0.outlineWidthPx, 2);
  assert.equal(r0.outlineOffsetPx, 4);
  assert.deepEqual({ ...r0.outlineColor }, { r: 10, g: 20, b: 30, a: 255 });
  assert.equal(r0.outlineColorMode, 0);
  assert.equal(r0.outlineColorModeName, 'rgba');
  assert.equal(r0.translate.kind, 0);
  assert.equal(r0.translate.raw, 'translate(50%, 10px)');
  assert.equal(r0.rotate.kind, 1);
  assert.equal(r0.rotate.deg, 45);
  assert.equal(r0.scale.kind, 2);
  assert.equal(r0.scale.x, 2);
  assert.equal(r0.scale.y, 3);
  assert.equal(r0.scale.z, 1);
  assert.equal(r0.perspective.kind, 1);
  assert.equal(r0.perspective.px, 100);
  assert.equal(r0.math.width, 'min(20px, 50%)');
  assert.equal(r0.math.bottom, 'calc(10px + 5px)');
  assert.equal(r0.math.height, null, 'empty math string id 0 decodes to null');
  assert.equal(r0.math.left, null);
  assert.deepEqual(r0.mathStrings, ['min(20px, 50%)', null, null, null, null, null, null, null, null, 'calc(10px + 5px)']);
  assert.deepEqual([...r0.origMarginPx], [7, 0, 3, 0]);
  assert.equal(r0.marginAutoMask, 2);
  assert.deepEqual({ ...r0.marginAuto }, { top: false, right: true, bottom: false, left: false });
  assert.equal(Object.isFrozen(r0), true);

  const r1 = decoded.rows[1];
  assert.equal(r1.flags, 0x0e);
  assert.equal(r1.cursorCode, 33);
  assert.equal(r1.cursorKeyword, 'zoom-in');
  assert.equal(r1.cursorUrlPrefix, 'url(cur.png), ');
  assert.equal(r1.cursor, 'url(cur.png), zoom-in');
  assert.equal(r1.direction, 'ltr');
  assert.equal(r1.writingMode, 'sideways-lr');
  assert.equal(r1.wordSpacingKindName, 'percent');
  assert.equal(r1.wordSpacingValue, 12.5);
  assert.equal(r1.outlineOffsetPx, -2);
  assert.equal(r1.outlineColorMode, 1);
  assert.equal(r1.outlineColorModeName, 'currentcolor');
  assert.equal(r1.translate.kind, 2);
  assert.equal(r1.translate.x, -4);
  assert.equal(r1.translate.y, 8);
  assert.equal(r1.translate.z, 16);
  assert.equal(r1.rotate.raw, 'rotate3d(1, 1, 0, 30deg)');
  assert.equal(r1.scale.raw, 'scale(150%, 2)');
  assert.equal(r1.perspective.raw, 'calc(10px * 2)');
  assert.equal(r1.math.width, 'clamp(10px, 50%, 200px)');
  assert.deepEqual([...r1.origMarginPx], [0, 0, 0, 0]);
  assert.equal(r1.marginAutoMask, 0);
});

test('SCX1 decoder: empty node table (nodeCount 0, empty pool) decodes to zero rows', () => {
  const bytes = encodeScx1({ rows: [] });
  assert.equal(bytes.length, 24);
  const decoded = decodeStyleExtrasTable(bytes);
  assert.equal(decoded.nodeCount, 0);
  assert.equal(decoded.stringCount, 0);
  assert.equal(decoded.poolBytes, 0);
  assert.equal(decoded.rowsOffset, 24);
  assert.deepEqual(decoded.rows, []);
  assert.deepEqual([...decoded.strings], ['']);
});

test('SCX1 decoder: accepts ArrayBuffer and non-zero byteOffset views', () => {
  const bytes = encodeScx1({ rows: [{ cursorCode: 6 }] });
  const fromArrayBuffer = decodeStyleExtrasTable(bytes.buffer.slice(0));
  assert.equal(fromArrayBuffer.rows[0].cursorKeyword, 'pointer');
  const padded = new Uint8Array(bytes.length + 7);
  padded.set(bytes, 3);
  const view = new Uint8Array(padded.buffer, 3, bytes.length);
  const decoded = decodeStyleExtrasTable(view);
  assert.equal(decoded.rows.length, 1);
  assert.equal(decoded.rows[0].cursorCode, 6);
  assert.throws(() => decodeStyleExtrasTable('not-bytes'), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.INVALID_BYTES);
});

test('SCX1 decoder: string interning reuses identical pool ids across rows and channels', () => {
  const bytes = encodeScx1({
    rows: [
      { math: ['min(20px, 50%)', 'min(20px, 50%)', '', '', '', '', '', '', '', ''] },
      { math: ['', '', 'min(20px, 50%)', '', '', '', '', '', '', ''] },
    ],
  });
  const decoded = decodeStyleExtrasTable(bytes);
  assert.equal(decoded.stringCount, 1, 'identical strings intern to one pool entry');
  assert.equal(decoded.rows[0].math.width, 'min(20px, 50%)');
  assert.equal(decoded.rows[0].math.height, 'min(20px, 50%)');
  assert.equal(decoded.rows[1].math.minWidth, 'min(20px, 50%)');
  assert.equal(decoded.rows[1].math.width, null);
});

// ---------------------------------------------------------------------------
// 2. SCX1 corruption negatives
// ---------------------------------------------------------------------------

test('SCX1 decoder: bad magic/version/header flags fail closed', () => {
  const valid = encodeScx1({ rows: [{ cursorCode: 6 }] });
  assert.throws(() => decodeStyleExtrasTable(valid.slice(0, 23)), hasScx1Error('truncated-header'));
  const badMagic = valid.slice();
  badMagic[0] = 0x58;
  assert.throws(() => decodeStyleExtrasTable(badMagic), hasScx1Error('bad-magic'));
  const badVersion = valid.slice();
  new DataView(badVersion.buffer).setUint32(4, 2, true);
  assert.throws(() => decodeStyleExtrasTable(badVersion), hasScx1Error('bad-version'));
  const badFlags = valid.slice();
  new DataView(badFlags.buffer).setUint32(20, 1, true);
  assert.throws(() => decodeStyleExtrasTable(badFlags), hasScx1Error('header-flags'));
});

test('SCX1 decoder: truncated pool, wrong pool bytes, nonzero padding and trailing/short length fail closed', () => {
  const valid = encodeScx1({ rows: [{ math: ['min(20px, 50%)'] }] });
  // Truncated pool: claim a bigger pool than the buffer holds.
  const truncatedPool = valid.slice(0, 30);
  assert.throws(() => decodeStyleExtrasTable(truncatedPool), hasScx1Error('truncated-pool'));
  // Pool byte length mismatch (poolBytes field smaller than actual entries).
  const shortPool = valid.slice();
  new DataView(shortPool.buffer).setUint32(16, 4, true);
  assert.throws(() => decodeStyleExtrasTable(shortPool), hasScx1Error('truncated-pool-entry'));
  // Nonzero padding byte between pool end and rowsOffset: craft poolBytes that
  // is not 4-aligned by interning a 1-byte string.
  const unaligned = encodeScx1({ rows: [{ cursorUrlPrefix: 'a', cursorCode: 6 }] });
  // pool = [4-byte len][1-byte 'a'] = 5 bytes -> 3 padding bytes.
  const padIdx = 24 + 5;
  unaligned[padIdx] = 1;
  assert.throws(() => decodeStyleExtrasTable(unaligned), hasScx1Error('pool-padding'));
  // Total length mismatch: one byte too many / too few.
  const extra = new Uint8Array(valid.length + 1);
  extra.set(valid);
  assert.throws(() => decodeStyleExtrasTable(extra), hasScx1Error('total-length'));
  assert.throws(() => decodeStyleExtrasTable(valid.slice(0, valid.length - 1)), hasScx1Error('total-length'));
  // Pool length mismatch: poolBytes field claims less than the packed records
  // while the total buffer length still matches the header arithmetic
  // (rowsOffset shrinks, so the tail becomes trailing bytes -> total-length);
  // to hit the packed-record mismatch itself, inflate poolBytes past the
  // records but keep the buffer sized for the original pool.
  const poolMismatch = valid.slice();
  const poolBytes = new DataView(poolMismatch.buffer).getUint32(16, true);
  new DataView(poolMismatch.buffer).setUint32(16, poolBytes - 1, true);
  assert.throws(
    () => decodeStyleExtrasTable(poolMismatch),
    (err) => err instanceof StyleKernelError
      && err.code === STYLE_KERNEL_ERROR.SCX1_INVALID
      && (err.details.reason === 'total-length' || err.details.reason === 'pool-length' || err.details.reason === 'truncated-pool-entry'),
  );
});

test('SCX1 decoder: unknown flag bits, out-of-range enums/colors, reserved words, non-finite f32 and bad string ids fail closed', () => {
  const rowOffset = (bytes) => 24 + align4(new DataView(bytes.buffer).getUint32(16, true));
  const mutateRow = (mutate) => {
    const bytes = encodeScx1({ rows: [{ cursorCode: 6, math: ['min(1px, 2px)'] }] });
    const base = rowOffset(bytes);
    const dv = new DataView(bytes.buffer);
    mutate(dv, base, bytes);
    return bytes;
  };
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b, 0x80, true))), hasScx1Error('row-flags'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 4, 37, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 12, 3, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 16, 6, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 20, 3, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 52, 2, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 56, 3, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 80, 2, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 96, 4, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 116, 2, true))), hasScx1Error('enum-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 36, 256, true))), hasScx1Error('color-range'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 72, 1, true))), hasScx1Error('reserved-nonzero'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 88, 1, true))), hasScx1Error('reserved-nonzero'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 188, 1, true))), hasScx1Error('reserved-nonzero'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 184, 0x10, true))), hasScx1Error('reserved-nonzero'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 24, 0x7fc00000, true))), hasScx1Error('non-finite'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 60, 0x7f800000, true))), hasScx1Error('non-finite'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 8, 99, true))), hasScx1Error('string-id'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 76, 99, true))), hasScx1Error('string-id'));
  assert.throws(() => decodeStyleExtrasTable(mutateRow((dv, b) => dv.setUint32(b + 128, 99, true))), hasScx1Error('string-id'));
});

test('SCX1 decoder: cursor URL prefix not ending with ", " and invalid UTF-8 fail closed', () => {
  const badPrefix = encodeScx1({ rows: [{ cursorCode: 6, cursorUrlPrefix: 'url(a.png)' }] });
  assert.throws(() => decodeStyleExtrasTable(badPrefix), hasScx1Error('cursor-prefix'));
  const badUtf8 = encodeScx1({ rows: [{ cursorUrlPrefix: 'url(a.png), ', cursorCode: 6 }] });
  const poolStringStart = 24 + 4;
  badUtf8[poolStringStart + 4] = 0xff;
  assert.throws(() => decodeStyleExtrasTable(badUtf8), hasScx1Error('utf8-lead'));
});

// ---------------------------------------------------------------------------
// 3. SCR1 valid decode
// ---------------------------------------------------------------------------

test('SCR1 decoder: exact header/entries/pool decode with non-ASCII values, empty value id 0 and byRow grouping', () => {
  const bytes = encodeScr1({
    entries: [
      { rowIndex: 0, name: '--brand-color', value: '#123456' },
      { rowIndex: 0, name: '--label', value: "'你好'" },
      { rowIndex: 1, name: '--brand-color', value: '#123456' },
      { rowIndex: 1, name: '--empty', value: '' },
      { rowIndex: 3, name: '--spaced', value: '  calc(10px + 2px) ' },
    ],
  });
  const decoded = decodeStyleCustomPropsTable(bytes, 4);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.entryCount, 5);
  assert.equal(decoded.stringCount, 7);
  assert.equal(decoded.poolOffset, 20 + 5 * 20);
  assert.equal(decoded.strings[0], '');
  assert.equal(decoded.entries.length, 5);
  assert.deepEqual({ ...decoded.entries[0] }, { rowIndex: 0, name: '--brand-color', value: '#123456', flags: 0 });
  assert.equal(decoded.entries[1].name, '--label');
  assert.equal(decoded.entries[1].value, "'你好'");
  assert.equal(decoded.entries[3].value, '', 'value string id 0 is the empty string');
  assert.equal(decoded.entries[4].value, '  calc(10px + 2px) ');
  assert.equal(decoded.byRow instanceof Map, true);
  assert.equal(decoded.byRow.get(0).get('--brand-color'), '#123456');
  assert.equal(decoded.byRow.get(0).get('--label'), "'你好'");
  assert.equal(decoded.byRow.get(1).get('--empty'), '');
  assert.equal(decoded.byRow.get(2), undefined, 'rows without custom props are absent');
  assert.equal(decoded.byRow.get(3).get('--spaced'), '  calc(10px + 2px) ');
  // Shared strings are interned: '--brand-color' and '#123456' reused.
  assert.equal(decoded.stringCount, 7);
});

test('SCR1 decoder: empty entry table E=0 decodes to a 20-byte header with empty Map', () => {
  const bytes = encodeScr1({ entries: [] });
  assert.equal(bytes.length, 20);
  const decoded = decodeStyleCustomPropsTable(bytes, 2);
  assert.equal(decoded.entryCount, 0);
  assert.equal(decoded.stringCount, 0);
  assert.equal(decoded.poolBytes, 0);
  assert.deepEqual(decoded.entries, []);
  assert.equal(decoded.byRow.size, 0);
  // An E=0 header with no node-count bound still decodes.
  const unbound = decodeStyleCustomPropsTable(bytes);
  assert.equal(unbound.byRow.size, 0);
});

// ---------------------------------------------------------------------------
// 4. SCR1 corruption negatives
// ---------------------------------------------------------------------------

test('SCR1 decoder: bad magic/version, truncated header and total length mismatch fail closed', () => {
  const valid = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1' }] });
  assert.throws(() => decodeStyleCustomPropsTable(valid.slice(0, 19)), hasScr1Error('truncated-header'));
  const badMagic = valid.slice();
  badMagic[0] = 0x58;
  assert.throws(() => decodeStyleCustomPropsTable(badMagic), hasScr1Error('bad-magic'));
  const badVersion = valid.slice();
  new DataView(badVersion.buffer).setUint32(4, 2, true);
  assert.throws(() => decodeStyleCustomPropsTable(badVersion), hasScr1Error('bad-version'));
  const extra = new Uint8Array(valid.length + 1);
  extra.set(valid);
  assert.throws(() => decodeStyleCustomPropsTable(extra), hasScr1Error('total-length'));
  assert.throws(() => decodeStyleCustomPropsTable(valid.slice(0, valid.length - 1)), hasScr1Error('total-length'));
  // Pool length mismatch: claim a smaller pool than the packed records.
  const poolMismatch = valid.slice();
  const poolBytes = new DataView(poolMismatch.buffer).getUint32(16, true);
  new DataView(poolMismatch.buffer).setUint32(16, poolBytes - 2, true);
  assert.throws(() => decodeStyleCustomPropsTable(poolMismatch), hasScr1Error('total-length'));
});

test('SCR1 decoder: non -- names, bad string ids, non-monotonic/out-of-range rows, reserved words and invalid UTF-8 fail closed', () => {
  // Name not starting with '--'.
  const badName = encodeScr1({ entries: [{ rowIndex: 0, name: 'brand-color', value: '1' }] });
  assert.throws(() => decodeStyleCustomPropsTable(badName, 1), hasScr1Error('name-format'));
  // Name too short ('--').
  const shortName = encodeScr1({ entries: [{ rowIndex: 0, name: '--', value: '1' }] });
  assert.throws(() => decodeStyleCustomPropsTable(shortName, 1), hasScr1Error('name-format'));
  // Name string id 0 is rejected.
  const zeroNameId = encodeScr1({ entries: [{ rowIndex: 0, nameId: 0, valueId: 0 }] });
  assert.throws(() => decodeStyleCustomPropsTable(zeroNameId, 1), hasScr1Error('name-string-id'));
  // Name string id out of range.
  const badNameId = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1', nameId: 99 }] });
  assert.throws(() => decodeStyleCustomPropsTable(badNameId, 1), hasScr1Error('name-string-id'));
  // Value string id out of range.
  const badValueId = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1', valueId: 99 }] });
  assert.throws(() => decodeStyleCustomPropsTable(badValueId, 1), hasScr1Error('value-string-id'));
  // rowIndex out of range for expected node count.
  const outOfRangeRow = encodeScr1({ entries: [{ rowIndex: 5, name: '--a', value: '1' }] });
  assert.throws(() => decodeStyleCustomPropsTable(outOfRangeRow, 3), hasScr1Error('row-index'));
  // Non-monotonic row indices.
  const nonMonotonic = encodeScr1({
    entries: [
      { rowIndex: 2, name: '--a', value: '1' },
      { rowIndex: 1, name: '--b', value: '2' },
    ],
  });
  assert.throws(() => decodeStyleCustomPropsTable(nonMonotonic, 4), hasScr1Error('row-order'));
  // Nonzero flags or reserved word.
  const badFlags = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1', flags: 1 }] });
  assert.throws(() => decodeStyleCustomPropsTable(badFlags, 1), hasScr1Error('entry-reserved'));
  const badReserved = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1', reserved: 1 }] });
  assert.throws(() => decodeStyleCustomPropsTable(badReserved, 1), hasScr1Error('entry-reserved'));
  // Invalid UTF-8 inside the trailing pool.
  const badUtf8 = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: 'xy' }] });
  const poolStart = 20 + 20;
  // pool: [4 len]['--a'] (7 bytes) then [4 len]['xy'] -> corrupt 'x' at +11.
  badUtf8[poolStart + 11] = 0xff;
  assert.throws(() => decodeStyleCustomPropsTable(badUtf8, 1), hasScr1Error('utf8-lead'));
  // Bad expectedNodeCount argument.
  assert.throws(() => decodeStyleCustomPropsTable(encodeScr1({ entries: [] }), -1), hasScr1Error('expected-node-count'));
});

// ---------------------------------------------------------------------------
// 5. Export inspection + session readers with synthetic exports
// ---------------------------------------------------------------------------

function makeSyntheticExports({ extrasBytes, customBytes, nodeCount, ptrBase = 256, partial = null, strideExtras = 48, strideCustom = 5 }) {
  const buffer = new ArrayBuffer(ptrBase + (extrasBytes ? extrasBytes.length + 4 : 0) + (customBytes ? customBytes.length : 0) + 16);
  const extrasPtr = ptrBase;
  const customPtr = ptrBase + (extrasBytes ? extrasBytes.length + 4 : 0);
  if (extrasBytes) new Uint8Array(buffer, extrasPtr, extrasBytes.length).set(extrasBytes);
  if (customBytes) new Uint8Array(buffer, customPtr, customBytes.length).set(customBytes);
  const customCount = customBytes ? new DataView(customBytes.buffer, customBytes.byteOffset, customBytes.byteLength).getUint32(8, true) : 0;
  const exportsObj = {
    memory: { buffer },
    air_style_node_count: () => nodeCount,
    air_style_extras_count: () => nodeCount,
    air_style_extras_ptr: () => extrasPtr,
    air_style_extras_len: () => (extrasBytes ? extrasBytes.length : 0),
    air_style_extras_stride_u32: () => strideExtras,
    air_style_custom_props_count: () => customCount,
    air_style_custom_props_ptr: () => customPtr,
    air_style_custom_props_len: () => (customBytes ? customBytes.length : 0),
    air_style_custom_props_stride_u32: () => strideCustom,
  };
  if (partial) {
    for (const name of [...STYLE_KERNEL_EXTRAS_EXPORTS, ...STYLE_KERNEL_CUSTOM_PROPS_EXPORTS]) delete exportsObj[name];
    for (const [name, value] of Object.entries(partial)) exportsObj[name] = value;
  }
  return exportsObj;
}

test('SCX1/SCR1 export inspection: absent -> available false, partial -> MISSING_EXPORT, full -> available true', () => {
  assert.deepEqual({ ...inspectStyleKernelExtrasExports({}) }, { available: false, missing: [] });
  assert.deepEqual({ ...inspectStyleKernelCustomPropsExports({}) }, { available: false, missing: [] });
  const partialExtras = makeSyntheticExports({
    nodeCount: 0,
    partial: { air_style_extras_count: () => 0, air_style_extras_ptr: () => 0 },
  });
  assert.throws(
    () => inspectStyleKernelExtrasExports(partialExtras),
    (err) => err instanceof StyleKernelError
      && err.code === STYLE_KERNEL_ERROR.MISSING_EXPORT
      && err.details.partial === true
      && err.details.exportGroup === 'computed-extras',
  );
  const partialCustom = makeSyntheticExports({
    nodeCount: 0,
    partial: { air_style_custom_props_count: () => 0, air_style_custom_props_ptr: () => 0, air_style_custom_props_len: 0 },
  });
  assert.throws(
    () => inspectStyleKernelCustomPropsExports(partialCustom),
    (err) => err instanceof StyleKernelError
      && err.code === STYLE_KERNEL_ERROR.MISSING_EXPORT
      && err.details.partial === true
      && err.details.exportGroup === 'custom-props',
  );
  const full = makeSyntheticExports({ nodeCount: 1, extrasBytes: encodeScx1({ rows: [{}] }), customBytes: encodeScr1({ entries: [] }) });
  assert.equal(inspectStyleKernelExtrasExports(full).available, true);
  assert.equal(inspectStyleKernelCustomPropsExports(full).available, true);
  // Absent exports return undefined from the readers.
  assert.equal(readStyleKernelExtrasTable({}, 1), undefined);
  assert.equal(readStyleKernelCustomPropsTable({}, 1), undefined);
});

test('SCX1/SCR1 session readers: decode through synthetic exports and fail closed on ABI anomalies', () => {
  const extrasBytes = encodeScx1({ rows: [{ cursorCode: 6, directionCode: 2 }] });
  const customBytes = encodeScr1({ entries: [{ rowIndex: 0, name: '--brand', value: '#123456' }] });
  const exportsObj = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes });
  const table = readStyleKernelExtrasTable(exportsObj, 7);
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0].cursorKeyword, 'pointer');
  assert.equal(table.rows[0].direction, 'rtl');
  assert.deepEqual(Array.from(table.bytes), Array.from(extrasBytes));
  const byRow = readStyleKernelCustomPropsTable(exportsObj, 7);
  assert.equal(byRow.get(0).get('--brand'), '#123456');

  // Stride mismatch fails closed.
  const badStride = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes, strideExtras: 40 });
  assert.throws(() => readStyleKernelExtrasTable(badStride, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  const badCustomStride = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes, strideCustom: 4 });
  assert.throws(() => readStyleKernelCustomPropsTable(badCustomStride, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  // Count mismatch vs node count.
  const badCount = makeSyntheticExports({ nodeCount: 2, extrasBytes, customBytes });
  assert.throws(() => readStyleKernelExtrasTable(badCount, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  // Out-of-memory pointer fails closed.
  const oob = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes });
  oob.air_style_extras_ptr = () => 0xfffffff0;
  assert.throws(() => readStyleKernelExtrasTable(oob, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  // Zero len / zero ptr with non-empty table fail closed.
  const zeroLen = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes });
  zeroLen.air_style_extras_len = () => 0;
  assert.throws(() => readStyleKernelExtrasTable(zeroLen, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  const zeroPtr = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes });
  zeroPtr.air_style_extras_ptr = () => 0;
  assert.throws(() => readStyleKernelExtrasTable(zeroPtr, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  // Non-integer export return fails closed.
  const nonInteger = makeSyntheticExports({ nodeCount: 1, extrasBytes, customBytes });
  nonInteger.air_style_extras_count = () => 'nope';
  assert.throws(() => readStyleKernelExtrasTable(nonInteger, 7), (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.ABI_VIOLATION);
  // SCR1 entry rowIndex out of node count bound fails closed.
  const badRow = encodeScr1({ entries: [{ rowIndex: 3, name: '--x', value: '1' }] });
  const rowBound = makeSyntheticExports({ nodeCount: 2, customBytes: badRow });
  assert.throws(
    () => readStyleKernelCustomPropsTable(rowBound, 7),
    (err) => err instanceof StyleKernelError && err.code === STYLE_KERNEL_ERROR.SCR1_INVALID,
  );
  // Magic constants stay pinned to the codec's little-endian ASCII wire layout.
  assert.equal(STYLE_KERNEL_SCX1_MAGIC, 'SCX1');
  assert.equal(STYLE_KERNEL_SCX1_STRIDE_U32, 48);
  assert.equal(STYLE_KERNEL_SCX1_ROW_BYTES, 192);
  assert.equal(STYLE_KERNEL_SCR1_MAGIC, 'SCR1');
  assert.equal(STYLE_KERNEL_SCR1_STRIDE_U32, 5);
  assert.equal(STYLE_KERNEL_SCR1_ENTRY_BYTES, 20);
  assert.equal(STYLE_KERNEL_EXTRAS_EXPORTS.length, 3);
  assert.equal(STYLE_KERNEL_CUSTOM_PROPS_EXPORTS.length, 3);

  const scx1Fixture = encodeScx1({ rows: [{ cursorCode: 6 }] });
  assert.equal(new DataView(scx1Fixture.buffer).getUint32(0, true), SCX1_MAGIC_U32);
  assert.equal(
    SCX1_MAGIC_U32,
    new DataView(UTF8.encode(STYLE_KERNEL_SCX1_MAGIC).buffer).getUint32(0, true),
  );
  assert.equal(decodeStyleExtrasTable(scx1Fixture).rows.length, 1);
  assert.throws(
    () => decodeStyleExtrasTable(encodeScx1({ rows: [{ cursorCode: 6 }], magic: SCX1_MAGIC_U32 + 1 })),
    hasScx1Error('bad-magic'),
  );

  const scr1Fixture = encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1' }] });
  assert.equal(new DataView(scr1Fixture.buffer).getUint32(0, true), SCR1_MAGIC_U32);
  assert.equal(
    SCR1_MAGIC_U32,
    new DataView(UTF8.encode(STYLE_KERNEL_SCR1_MAGIC).buffer).getUint32(0, true),
  );
  assert.equal(decodeStyleCustomPropsTable(scr1Fixture, 1).entryCount, 1);
  assert.throws(
    () => decodeStyleCustomPropsTable(encodeScr1({ entries: [{ rowIndex: 0, name: '--a', value: '1' }], magic: SCR1_MAGIC_U32 + 1 }), 1),
    hasScr1Error('bad-magic'),
  );
});
