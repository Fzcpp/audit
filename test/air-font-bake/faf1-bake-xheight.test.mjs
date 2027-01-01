import test from 'node:test';
import assert from 'node:assert/strict';

import * as api from '../../tools/air-font-bake/index.mjs';
import {
  readSfntXHeightUnits,
  SFNT_OS2_TAG,
  SFNT_OS2_XHEIGHT_OFFSET,
  SFNT_OS2_XHEIGHT_VERSION,
} from '../../tools/air-font-bake/subset.mjs';
import { encodeFontAsset, decodeFontAsset } from '../../src/air-font/font-asset.mjs';

const HEAD_TAG = 0x68656164;
const OS2_TAG = SFNT_OS2_TAG;
const TTCF_TAG = 0x74746366;

function pushU16(arr, v) {
  arr.push((v >>> 8) & 0xff, v & 0xff);
}

function pushI16(arr, v) {
  pushU16(arr, v < 0 ? v + 0x10000 : v);
}

function pushU32(arr, v) {
  arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}

function buildHead(unitsPerEm) {
  const bytes = new Uint8Array(54);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(18, unitsPerEm, false);
  return bytes;
}

function buildOs2({ version, sxHeight = 0, length }) {
  const size = length !== undefined ? length : (version >= 2 ? 96 : 86);
  const bytes = new Uint8Array(size);
  const dv = new DataView(bytes.buffer);
  dv.setUint16(0, version, false);
  if (version >= 2 && size >= SFNT_OS2_XHEIGHT_OFFSET + 2) {
    dv.setInt16(SFNT_OS2_XHEIGHT_OFFSET, sxHeight, false);
  }
  if (version >= 2 && size >= 90) {
    dv.setInt16(88, 700, false);
  }
  return bytes;
}

function buildSfnt({ unitsPerEm = 2048, os2 = buildOs2({ version: 2, sxHeight: 1024 }) } = {}, baseOffset = 0) {
  const tables = [
    { tag: HEAD_TAG, data: buildHead(unitsPerEm) },
  ];
  if (os2 !== null) tables.push({ tag: OS2_TAG, data: os2 });
  tables.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const headerSize = 12 + tables.length * 16;
  let total = headerSize;
  const offsets = [];
  for (const t of tables) {
    offsets.push(total);
    total += (t.data.byteLength + 3) & ~3;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, tables.length, false);
  tables.forEach((t, i) => {
    const rec = 12 + i * 16;
    dv.setUint32(rec, t.tag, false);
    dv.setUint32(rec + 8, baseOffset + offsets[i], false);
    dv.setUint32(rec + 12, t.data.byteLength, false);
    out.set(t.data, offsets[i]);
  });
  return out;
}

function buildTtc(faceSpecs) {
  const headerSize = 12 + faceSpecs.length * 4;
  const faceOffsets = [];
  let cursor = headerSize;
  for (const spec of faceSpecs) {
    faceOffsets.push(cursor);
    const face = buildSfnt(spec, cursor);
    cursor += (face.byteLength + 3) & ~3;
  }
  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, TTCF_TAG, false);
  dv.setUint32(4, 0x00010000, false);
  dv.setUint32(8, faceSpecs.length, false);
  faceSpecs.forEach((spec, i) => {
    dv.setUint32(12 + i * 4, faceOffsets[i], false);
    out.set(buildSfnt(spec, faceOffsets[i]), faceOffsets[i]);
  });
  return out;
}

test('readSfntXHeightUnits reads OS/2 v2 sxHeight at offset 86 (int16 BE)', () => {
  assert.equal(SFNT_OS2_XHEIGHT_OFFSET, 86);
  assert.equal(SFNT_OS2_XHEIGHT_VERSION, 2);
  const font = buildSfnt({ unitsPerEm: 2048, os2: buildOs2({ version: 2, sxHeight: 1024 }) });
  assert.equal(readSfntXHeightUnits(font), 1024);
  assert.equal(readSfntXHeightUnits(font, { unitsPerEm: 2048 }), 1024);
  assert.equal(readSfntXHeightUnits(font, { faceIndex: 0 }), 1024);
  // ArrayBuffer and DataView inputs are accepted too.
  assert.equal(readSfntXHeightUnits(font.buffer.slice(0)), 1024);
  assert.equal(readSfntXHeightUnits(new DataView(font.buffer, font.byteOffset, font.byteLength)), 1024);
});

test('readSfntXHeightUnits parses OS/2 v3/v4/v5 tables the same way', () => {
  for (const version of [2, 3, 4, 5]) {
    const font = buildSfnt({ unitsPerEm: 1000, os2: buildOs2({ version, sxHeight: 520, length: 100 }) });
    assert.equal(readSfntXHeightUnits(font), 520, `OS/2 v${version} sxHeight`);
  }
});

test('readSfntXHeightUnits fails closed on OS/2 v1 (no sxHeight field) and short tables', () => {
  const v1 = buildSfnt({ unitsPerEm: 2048, os2: buildOs2({ version: 1 }) });
  assert.equal(readSfntXHeightUnits(v1), null, 'OS/2 v1 has no sxHeight: null sentinel, never misread');

  // Version 2 declared but truncated before offset 88: must not read out of bounds.
  const truncated = buildSfnt({
    unitsPerEm: 2048,
    os2: (() => {
      const b = buildOs2({ version: 2, sxHeight: 1024 });
      return b.subarray(0, 87);
    })(),
  });
  assert.equal(readSfntXHeightUnits(truncated), null);
});

test('readSfntXHeightUnits rejects non-positive and implausible sxHeight values', () => {
  const zero = buildSfnt({ unitsPerEm: 2048, os2: buildOs2({ version: 2, sxHeight: 0 }) });
  assert.equal(readSfntXHeightUnits(zero), null);
  const negative = buildSfnt({ unitsPerEm: 2048, os2: buildOs2({ version: 2, sxHeight: -12 }) });
  assert.equal(readSfntXHeightUnits(negative), null);
  const huge = buildSfnt({ unitsPerEm: 1000, os2: buildOs2({ version: 2, sxHeight: 4000 }) });
  assert.equal(readSfntXHeightUnits(huge), null, 'sxHeight >= unitsPerEm * 4 is rejected');
  const boundary = buildSfnt({ unitsPerEm: 1000, os2: buildOs2({ version: 2, sxHeight: 3999 }) });
  assert.equal(readSfntXHeightUnits(boundary), 3999);
});

test('readSfntXHeightUnits handles missing/corrupt fonts and TTC face offsets', () => {
  assert.equal(readSfntXHeightUnits(new Uint8Array(0)), null);
  assert.equal(readSfntXHeightUnits(new Uint8Array(8)), null);
  const noOs2 = buildSfnt({ unitsPerEm: 2048, os2: null });
  assert.equal(readSfntXHeightUnits(noOs2), null);
  assert.equal(readSfntXHeightUnits(noOs2, { faceIndex: 1 }), null, 'non-TTC faceIndex != 0 is missing');
  assert.throws(() => readSfntXHeightUnits(noOs2, { faceIndex: -1 }), RangeError);
  assert.throws(() => readSfntXHeightUnits('not-bytes'), TypeError);

  const ttc = buildTtc([
    { unitsPerEm: 2048, os2: buildOs2({ version: 2, sxHeight: 1024 }) },
    { unitsPerEm: 1000, os2: buildOs2({ version: 2, sxHeight: 510 }) },
  ]);
  assert.equal(readSfntXHeightUnits(ttc, { faceIndex: 0 }), 1024);
  assert.equal(readSfntXHeightUnits(ttc, { faceIndex: 1 }), 510);
  assert.equal(readSfntXHeightUnits(ttc, { faceIndex: 2 }), null);
});

test('sxHeight flows into FAF1 v2 xHeightUnits and decodes to the real em ratio', () => {
  const unitsPerEm = 2048;
  const sxHeight = 1024;
  const font = buildSfnt({ unitsPerEm, os2: buildOs2({ version: 2, sxHeight }) });
  const xHeightUnits = readSfntXHeightUnits(font);
  assert.equal(xHeightUnits, sxHeight);

  const fontSizePx = 2048;
  const asset = {
    unitsPerEm,
    fontSizePx,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 0,
    xHeightUnits,
    codePoints: [65],
    advancesUnits: [1200],
  };
  const bytes = encodeFontAsset(asset, { version: 2 });
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.hasXHeight, true);
  assert.equal(decoded.xHeightUnits, sxHeight);
  assert.equal(decoded.xHeight, Math.fround(sxHeight));
  assert.equal(decoded.xHeight / decoded.unitsPerEm, 0.5, '1024/2048 = 0.5em');

  // At 60px, x-height is 30px (0.5em) from real font units instead of the 0.5em fallback guess.
  const at60 = decodeFontAsset(encodeFontAsset({ ...asset, fontSizePx: 60 }, { version: 2 }));
  assert.ok(Math.abs(at60.xHeight - 30) < 1e-4, `xHeight at 60px: ${at60.xHeight}`);

  // Missing sxHeight keeps the fail-closed 0xFFFFFFFF sentinel (hasXHeight false).
  const v1 = buildSfnt({ unitsPerEm, os2: buildOs2({ version: 1 }) });
  const missing = readSfntXHeightUnits(v1);
  assert.equal(missing, null);
  const sentinel = decodeFontAsset(encodeFontAsset({ ...asset, xHeightUnits: missing }, { version: 2 }));
  assert.equal(sentinel.hasXHeight, false);
  assert.equal(sentinel.xHeightUnits, null);
  assert.equal(sentinel.xHeight, null);
});

test('air-font-bake index re-exports readSfntXHeightUnits', () => {
  assert.equal(typeof api.readSfntXHeightUnits, 'function');
  assert.equal(api.SFNT_OS2_XHEIGHT_OFFSET, 86);
  assert.equal(api.SFNT_OS2_XHEIGHT_MIN_LENGTH, 88);
  assert.equal(api.readSfntXHeightUnits, readSfntXHeightUnits);
});
