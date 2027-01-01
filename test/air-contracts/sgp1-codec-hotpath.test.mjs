import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SGP1_MAGIC, SGP1_VK, SGP1_ORIGIN, SGP1_PAINT_KIND, SVG_PAINT_PROP_IDS,
  Sgp1DecodeError, decodeSgp1, sgp1Checksum,
} from '../../src/air-contracts/sgp1-codec.mjs';

const SRC_PATH = new URL('../../src/air-contracts/sgp1-codec.mjs', import.meta.url);

function pushU32(words, v) { words.push(v >>> 0); }
function pushF32(words, v) {
  const b = new ArrayBuffer(4);
  const dv = new DataView(b);
  dv.setFloat32(0, v, true);
  pushU32(words, dv.getUint32(0, true));
}

function buildFixtureSgp1(entriesForNodes, strings, flags = 1) {
  const enc = new TextEncoder();
  const poolU32 = [0];
  const byteChunks = [];
  let byteLen = 0;
  for (const s of strings) {
    const b = enc.encode(s);
    byteChunks.push(b);
    byteLen += b.length;
    poolU32.push(byteLen);
  }
  const poolBytes = new Uint8Array(Math.ceil(byteLen / 4) * 4);
  let pos = 0;
  for (const b of byteChunks) { poolBytes.set(b, pos); pos += b.length; }
  const poolWords = poolU32.slice();
  const pd = new DataView(poolBytes.buffer);
  for (let i = 0; i < poolBytes.length / 4; i += 1) poolWords.push(pd.getUint32(i * 4, true));

  const rowBlobs = [];
  for (const entries of entriesForNodes) {
    const rw = [];
    pushU32(rw, entries.length);
    pushU32(rw, 0);
    pushU32(rw, 0);
    for (const e of entries) {
      pushU32(rw, (e.propId & 0xffff) | ((e.origin & 0xff) << 16) | ((e.valueKind & 0xff) << 24));
      pushU32(rw, (e.important ? 1 : 0) | ((e.paintKind || 0) << 8));
      const v = e.value;
      if (e.valueKind === SGP1_VK.COLOR) for (const x of v) pushF32(rw, x);
      else if (e.valueKind === SGP1_VK.PAINT) { for (const x of v.color) pushF32(rw, x); pushU32(rw, v.urlId); }
      else if (e.valueKind === SGP1_VK.OPACITY || e.valueKind === SGP1_VK.NUMBER) pushF32(rw, v);
      else if (e.valueKind === SGP1_VK.LENGTH) { pushU32(rw, v.unit); pushF32(rw, v.value); pushF32(rw, v.pxTerm); }
      else if (e.valueKind === SGP1_VK.KEYWORD) pushU32(rw, v);
      else if (e.valueKind === SGP1_VK.IDENT || e.valueKind === SGP1_VK.URL_REF) pushU32(rw, v.id);
      else if (e.valueKind === SGP1_VK.DASH_LIST) { pushU32(rw, v.length); for (const [val, unit] of v) { pushF32(rw, val); pushU32(rw, unit); } }
    }
    rowBlobs.push(rw);
  }

  const headerWords = 12;
  const dirWords = [];
  let rowCursor = headerWords + entriesForNodes.length * 2;
  for (const rw of rowBlobs) {
    pushU32(dirWords, rw.length ? rowCursor : 0);
    pushU32(dirWords, rw.length);
    rowCursor += rw.length;
  }
  const poolOffsetWords = rowCursor;

  const all = [];
  pushU32(all, SGP1_MAGIC);
  pushU32(all, 1);
  pushU32(all, 1);
  pushU32(all, entriesForNodes.length);
  pushU32(all, flags);
  pushU32(all, 0);
  pushU32(all, headerWords);
  pushU32(all, poolOffsetWords);
  pushU32(all, strings.length);
  pushU32(all, poolWords.length);
  pushU32(all, 0);
  pushU32(all, 0);
  const full = all.concat(dirWords);
  for (const rb of rowBlobs) for (const w of rb) full.push(w);
  for (const w of poolWords) full.push(w);
  full[5] = full.length;
  const buf = new ArrayBuffer(full.length * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < full.length; i += 1) dv.setUint32(i * 4, full[i] >>> 0, true);
  const bytes = new Uint8Array(buf);
  dv.setUint32(40, sgp1Checksum(bytes), true);
  return bytes;
}

function referenceChecksum(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = i >= 40 && i < 44 ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function sampleEntries() {
  const P = (name) => SVG_PAINT_PROP_IDS[name];
  return [
    { propId: P('fill'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.COLOR, important: false, value: [0.5, 0.25, 0.75, 1] },
    { propId: P('stroke'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.PAINT, important: true, paintKind: SGP1_PAINT_KIND.URL, value: { color: [1, 0, 0, 1], urlId: 1 } },
    { propId: P('fill-opacity'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.OPACITY, important: false, value: 0.5 },
    { propId: P('stroke-miterlimit'), origin: SGP1_ORIGIN.INHERITED_ONLY, valueKind: SGP1_VK.NUMBER, important: false, value: 4 },
    { propId: P('stroke-width'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.LENGTH, important: false, value: { unit: 1, value: 2.5, pxTerm: 2.5 } },
    { propId: P('stroke-linecap'), origin: SGP1_ORIGIN.RESET_INITIAL, valueKind: SGP1_VK.KEYWORD, important: false, value: 2 },
    { propId: P('font-family'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.IDENT, important: false, value: { id: 2 } },
    { propId: P('stroke-dasharray'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.DASH_LIST, important: false, value: [[4, 1], [2, 2]] },
    { propId: P('clip-path'), origin: SGP1_ORIGIN.UNRESOLVED_VAR, valueKind: SGP1_VK.URL_REF, important: false, value: { id: 3 } },
    { propId: P('mask'), origin: SGP1_ORIGIN.RESET_INITIAL, valueKind: SGP1_VK.NONE, important: false, value: null },
  ];
}

function sampleStrings() {
  return ['#grad', 'Inter, sans-serif', '#clip'];
}

test('decodeSgp1 decodes all value kinds and UTF-8 lengths', () => {
  const strings = [
    '', 'plain-ascii', 'é', '中', '😀', 'mix-é-中-😀-end',
    'a'.repeat(4095), 'b'.repeat(4096), 'c'.repeat(4097), 'd'.repeat(9000),
    '中'.repeat(5000), '😀'.repeat(2500), 'x中'.repeat(3000),
  ];
  const bytes = buildFixtureSgp1([[], sampleEntries(), [], sampleEntries()], strings, 1);
  const d = decodeSgp1(bytes);
  assert.deepEqual(d.strings, strings);
  assert.equal(d.nodeCount, 4);
  assert.equal(d.canonical, true);
  assert.deepEqual(d.rows[0], []);
  assert.deepEqual(d.rows[2], []);
  const [fill, stroke, opacity, number, length, keyword, ident, dash, urlRef, none] = d.rows[1];
  assert.equal(fill.propName, 'fill');
  assert.equal(fill.valueKind, SGP1_VK.COLOR);
  assert.equal(fill.value.length, 4);
  assert.ok(Math.abs(fill.value[0] - 0.5) < 1e-6);
  assert.equal(stroke.important, true);
  assert.equal(stroke.paintKind, SGP1_PAINT_KIND.URL);
  assert.equal(stroke.value.url, strings[0]);
  assert.equal(stroke.value.urlId, 1);
  assert.equal(opacity.valueKind, SGP1_VK.OPACITY);
  assert.equal(number.valueKind, SGP1_VK.NUMBER);
  assert.equal(length.value.unit, 1);
  assert.equal(keyword.value, 2);
  assert.equal(ident.value, strings[1]);
  assert.equal(ident.valueId, 2);
  assert.equal(dash.value.length, 2);
  assert.equal(dash.value[1][0], 2);
  assert.equal(dash.value[1][1], 2);
  assert.equal(urlRef.value, strings[2]);
  assert.equal(urlRef.valueId, 3);
  assert.equal(none.value, null);
  assert.equal(none.paintKind, 0);
  assert.deepEqual(d.rows[3], d.rows[1]);
});

test('zero string ids decode to null with valueId 0', () => {
  const P = (name) => SVG_PAINT_PROP_IDS[name];
  const entries = [
    { propId: P('font-family'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.IDENT, important: false, value: { id: 0 } },
    { propId: P('clip-path'), origin: SGP1_ORIGIN.UNRESOLVED_VAR, valueKind: SGP1_VK.URL_REF, important: false, value: { id: 0 } },
    { propId: P('stroke'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.PAINT, important: false, paintKind: SGP1_PAINT_KIND.URL, value: { color: [0, 0, 0, 1], urlId: 0 } },
  ];
  const d = decodeSgp1(buildFixtureSgp1([entries], ['only'], 0));
  assert.equal(d.canonical, false);
  assert.equal(d.rows[0][0].value, null);
  assert.equal(d.rows[0][0].valueId, 0);
  assert.equal(d.rows[0][1].value, null);
  assert.equal(d.rows[0][1].valueId, 0);
  assert.equal(d.rows[0][2].value.url, null);
});

test('decodeSgp1 rejects invalid UTF-8 with the strict decoder codes', () => {
  const bad = [
    [[0xc3], 'truncated 2-byte utf8'],
    [[0x61, 0xc3], 'truncated 2-byte utf8'],
    [[0xc3, 0x28], 'bad utf8 continuation'],
    [[0xe2, 0x82], 'truncated 3-byte utf8'],
    [[0xe2, 0x28, 0x80], 'bad utf8 continuation'],
    [[0xe0, 0x80, 0x80], 'overlong utf8'],
    [[0xed, 0xa0, 0x80], 'surrogate in utf8'],
    [[0xf0, 0x9f, 0x98], 'truncated 4-byte utf8'],
    [[0xf0, 0x9f, 0x28, 0x80], 'bad utf8 continuation'],
    [[0xf0, 0x80, 0x80, 0x80], 'overlong utf8'],
    [[0xf4, 0x90, 0x80, 0x80], 'codepoint > U+10FFFF'],
    [[0x80], 'invalid utf8 leading byte'],
    [[0xc0, 0x80], 'invalid utf8 leading byte'],
    [[0xf5, 0x80, 0x80, 0x80], 'invalid utf8 leading byte'],
    [[0x61, 0x62, 0xff], 'invalid utf8 leading byte'],
  ];
  for (const [seq, message] of bad) {
    const bytes = buildTinyPoolSgp1(seq);
    assert.throws(() => decodeSgp1(bytes), (e) => e instanceof Sgp1DecodeError && e.code === 'INVALID_UTF8' && e.message === message, 'seq ' + Array.from(seq));
  }
});

function buildTinyPoolSgp1(seq) {
  const paddedBytes = new Uint8Array(Math.ceil(seq.length / 4) * 4);
  paddedBytes.set(seq, 0);
  const poolWords = paddedBytes.length / 4;
  const poolWordCount = 2 + poolWords;
  const totalWords = 16 + poolWords;
  const buf = new ArrayBuffer(totalWords * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, SGP1_MAGIC, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, 1, true);
  dv.setUint32(12, 1, true);
  dv.setUint32(16, 1, true);
  dv.setUint32(20, totalWords, true);
  dv.setUint32(24, 12, true);
  dv.setUint32(28, 14, true);
  dv.setUint32(32, 1, true);
  dv.setUint32(36, poolWordCount, true);
  dv.setUint32(40, 0, true);
  dv.setUint32(44, 0, true);
  dv.setUint32(48, 0, true);
  dv.setUint32(52, 0, true);
  dv.setUint32(56, 0, true);
  dv.setUint32(60, seq.length, true);
  new Uint8Array(buf).set(paddedBytes, 64);
  dv.setUint32(40, sgp1Checksum(new Uint8Array(buf)), true);
  return new Uint8Array(buf);
}

test('sgp1Checksum matches the zeroed checksum-word reference', () => {
  const lengths = [0, 1, 3, 4, 39, 40, 41, 43, 44, 45, 48, 49, 64, 100, 257, 1000];
  for (const len of lengths) {
    const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 29 + 7) & 0xff);
    const snapshot = bytes.slice();
    assert.equal(sgp1Checksum(bytes), referenceChecksum(bytes), 'len ' + len);
    assert.deepEqual(bytes, snapshot);
    assert.equal(sgp1Checksum(bytes.buffer), referenceChecksum(bytes), 'arraybuffer len ' + len);
  }
});

test('decodeSgp1 accepts ArrayBuffer and non-zero byteOffset views', () => {
  const bytes = buildFixtureSgp1([[], sampleEntries()], sampleStrings(), 1);
  const fromView = decodeSgp1(bytes);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const fromAb = decodeSgp1(ab);
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 4);
  const view = padded.subarray(4, 4 + bytes.length);
  const fromOffsetView = decodeSgp1(view);
  assert.deepEqual(fromAb, fromView);
  assert.deepEqual(fromOffsetView, fromView);
  const dv = new DataView(ab);
  assert.equal(dv.getUint32(40, true), sgp1Checksum(bytes));
});

test('decodeSgp1 returns fresh objects on every call (mutation does not pollute later calls)', () => {
  const bytes = buildFixtureSgp1([[], sampleEntries()], sampleStrings(), 1);
  const a = decodeSgp1(bytes);
  const b = decodeSgp1(bytes);
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.notEqual(a.strings, b.strings);
  assert.notEqual(a.rows, b.rows);
  assert.notEqual(a.rows[1], b.rows[1]);
  assert.notEqual(a.rows[1][0], b.rows[1][0]);
  assert.notEqual(a.rows[1][0].value, b.rows[1][0].value);

  a.strings.push('injected');
  a.strings[0] = 'mutated';
  a.rows[1][0].value[0] = 99;
  a.rows[1][1].value.url = 'mutated';
  a.rows[1].push({ propId: 1, propName: 'fill', origin: 1, valueKind: SGP1_VK.NONE, important: false, paintKind: 0, value: null });
  a.rows.push([]);
  a.nodeCount = 999;
  a.flags = 12345;

  const c = decodeSgp1(bytes);
  assert.deepEqual(c, b);
  assert.equal(c.strings.length, 3);
  assert.equal(c.strings[0], '#grad');
  assert.equal(c.rows.length, 2);
  assert.equal(c.rows[1].length, 10);
  assert.equal(c.rows[1][0].value[0], 0.5);
  assert.equal(c.rows[1][1].value.url, '#grad');
  assert.equal(c.nodeCount, 2);

  const d = decodeSgp1(bytes);
  assert.deepEqual(d, c);
  assert.notEqual(d, c);
});

test('decodeSgp1 enforces checksum and VALUE_BOUNDS', () => {
  const bytes = buildFixtureSgp1([[], sampleEntries()], sampleStrings(), 1);
  const tampered = bytes.slice();
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decodeSgp1(tampered), (e) => e instanceof Sgp1DecodeError && e.code === 'CHECKSUM_MISMATCH');

  const P = (name) => SVG_PAINT_PROP_IDS[name];
  const shortColor = [{ propId: P('fill'), origin: SGP1_ORIGIN.DIRECT, valueKind: SGP1_VK.COLOR, important: false, value: [0.5, 0.25] }];
  const shortBytes = buildFixtureSgp1([shortColor], [], 1);
  assert.throws(() => decodeSgp1(shortBytes), (e) => e instanceof Sgp1DecodeError && e.code === 'VALUE_BOUNDS' && e.message === 'entry value words past row end');
});

test('sgp1-codec source stays browser-safe ESM', () => {
  const src = readFileSync(SRC_PATH, 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(src), false);
  assert.equal(/new\s+(TextEncoder|TextDecoder)\b/.test(src), false);
  for (const name of ['decodeUtf8Strict', 'asciiBytesToString', 'charCodesToString']) {
    assert.ok(src.includes('function ' + name + '('), name);
  }
});
