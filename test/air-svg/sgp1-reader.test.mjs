import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SGP1_MAGIC, SGP1_VK, SGP1_ORIGIN, SGP1_PAINT_KIND, SVG_PAINT_PROP_NAMES, SVG_PAINT_PROP_IDS,
  Sgp1DecodeError, decodeSgp1, sgp1Checksum, getSgp1Entries, readSessionSgp1Bytes, readSessionSgp1,
} from '../../src/air-contracts/sgp1-codec.mjs';

function pushU32(words, v) { words.push(v >>> 0); }
function pushF32(words, v) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); pushU32(words, new DataView(b).getUint32(0, true)); }

function buildFixtureSgp1(entriesForNodes, strings) {
  const words = new Array(12).fill(0);
  const dirWords = [];
  const rowBlobs = [];
  for (const entries of entriesForNodes) {
    const rw = [];
    pushU32(rw, entries.length);
    pushU32(rw, 0);
    pushU32(rw, 0);
    for (const e of entries) {
      const w0 = (e.propId & 0xffff) | ((e.origin & 0xff) << 16) | ((e.valueKind & 0xff) << 24);
      pushU32(rw, w0);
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
  // String pool: (stringCount+1) offsets + utf8 bytes padded to u32
  const enc = new TextEncoder();
  const poolU32 = [];
  const byteChunks = [];
  let byteLen = 0;
  poolU32.push(0);
  for (const s of strings) { const b = enc.encode(s); byteChunks.push(b); byteLen += b.length; poolU32.push(byteLen); }
  const poolBytes = new Uint8Array(Math.ceil(byteLen / 4) * 4);
  let pos = 0;
  for (const b of byteChunks) { poolBytes.set(b, pos); pos += b.length; }
  const poolTailWords = Math.floor(poolBytes.length / 4);
  const poolWords = poolU32.slice();
  const pd = new DataView(poolBytes.buffer);
  for (let i = 0; i < poolTailWords; i++) poolWords.push(pd.getUint32(i * 4, true));

  const headerWords = 12;
  const dirCount = entriesForNodes.length * 2;
  let rowCursor = headerWords + dirCount;
  const poolOffsetWords = rowCursor + rowBlobs.reduce((a, r) => a + r.length, 0);
  pushU32(dirWords, 0); // placeholder overwritten below
  dirWords.length = 0;
  for (const rw of rowBlobs) { pushU32(dirWords, rw.length ? rowCursor : 0); pushU32(dirWords, rw.length); rowCursor += rw.length; }

  const all = [];
  pushU32(all, SGP1_MAGIC); pushU32(all, 1); pushU32(all, 1);
  pushU32(all, entriesForNodes.length); pushU32(all, 1); pushU32(all, 0);
  pushU32(all, 12); pushU32(all, poolOffsetWords); pushU32(all, strings.length); pushU32(all, poolWords.length);
  pushU32(all, 0); pushU32(all, 0);
  const full = all.concat(dirWords);
  for (const rb of rowBlobs) for (const w of rb) full.push(w);
  for (const w of poolWords) full.push(w);
  full[5] = full.length;
  const buf = new ArrayBuffer(full.length * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < full.length; i++) dv.setUint32(i * 4, full[i] >>> 0, true);
  const bytes = new Uint8Array(buf);
  dv.setUint32(40, sgp1Checksum(bytes), true);
  return bytes;
}

function sampleBytes() {
  const P = (name) => SVG_PAINT_PROP_IDS[name];
  const nodes = [
    [],
    [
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
    ],
  ];
  return { bytes: buildFixtureSgp1(nodes, ['#grad', 'Inter, sans-serif', '#clip']), nodes };
}

test('decodeSgp1 roundtrips all 10 value kinds, strings (UTF-8), origins and flags', () => {
  const { bytes } = sampleBytes();
  const d = decodeSgp1(bytes);
  assert.equal(d.version, 1);
  assert.equal(d.nodeCount, 2);
  assert.equal(d.canonical, true);
  assert.deepEqual(d.strings, ['#grad', 'Inter, sans-serif', '#clip']);
  assert.deepEqual(d.rows[0], []);
  const r = d.rows[1];
  assert.equal(r.length, 10);
  assert.deepEqual(r[0].value, [0.5, 0.25, 0.75, 1]);
  assert.equal(r[0].propName, 'fill');
  assert.deepEqual(r[1].value.color, [1, 0, 0, 1]);
  assert.equal(r[1].value.url, '#grad');
  assert.equal(r[1].value.urlId, 1);
  assert.equal(r[1].important, true);
  assert.equal(r[1].paintKind, SGP1_PAINT_KIND.URL);
  assert.equal(r[2].value, 0.5);
  assert.equal(r[3].origin, SGP1_ORIGIN.INHERITED_ONLY);
  assert.equal(r[4].value.unit, 1);
  assert.equal(r[4].value.value, 2.5);
  assert.equal(r[5].value, 2);
  assert.equal(r[6].value, 'Inter, sans-serif');
  assert.equal(r[6].valueId, 2);
  assert.deepEqual(r[7].value, [[4, 1], [2, 2]]);
  assert.equal(r[8].value, '#clip');
  assert.equal(r[9].value, null);
  assert.equal(getSgp1Entries(d, 1, 'fill').length, 1);
  assert.equal(getSgp1Entries(d, 1, 2)[0].propName, 'stroke');
  assert.deepEqual(getSgp1Entries(d, 0, 'fill'), []);
  assert.deepEqual(getSgp1Entries(d, 99, 'fill'), []);
});

test('decodeSgp1 fails closed on corrupted or malformed streams', () => {
  const { bytes } = sampleBytes();
  const clone = () => bytes.slice();
  const badMagic = clone(); badMagic[0] ^= 1;
  assert.throws(() => decodeSgp1(badMagic), Sgp1DecodeError);
  const badCk = clone(); badCk[badCk.length - 1] ^= 0xff;
  assert.throws(() => decodeSgp1(badCk), (e) => e instanceof Sgp1DecodeError && e.code === 'CHECKSUM_MISMATCH');
  assert.throws(() => decodeSgp1(bytes.slice(0, 20)), (e) => e.code === 'TRUNCATED_HEADER');
  assert.throws(() => decodeSgp1(bytes.slice(0, bytes.length - 4)), (e) => e.code === 'TOTAL_WORDS_MISMATCH' || e.code === 'POOL_EXTENT');
  // Force bad string pool offsets order then recompute checksum -> STRING_POOL_ORDER
  const badPool = clone();
  const dv = new DataView(badPool.buffer);
  const poolOffWords = dv.getUint32(7 * 4, true);
  dv.setUint32((poolOffWords + 2) * 4, 0, true); // offsets[2] < offsets[1] while offsets[0]=0? keep monotonic break at [1]>[2]
  dv.setUint32((poolOffWords + 1) * 4, 0, true);
  dv.setUint32((poolOffWords + 2) * 4, 2, true);
  dv.setUint32(40, sgp1Checksum(badPool), true);
  // offsets[1]=0 < offsets[2]=2 is monotonic (valid); instead force offsets[1] huge
  dv.setUint32((poolOffWords + 1) * 4, 999999, true);
  dv.setUint32(40, sgp1Checksum(badPool), true);
  assert.throws(() => decodeSgp1(badPool), Sgp1DecodeError);
  assert.equal(SVG_PAINT_PROP_NAMES.length, 50);
});

test('readSessionSgp1Bytes / readSessionSgp1 read from linear memory safely', () => {
  const { bytes } = sampleBytes();
  const mem = new WebAssembly.Memory({ initial: 1 });
  new Uint8Array(mem.buffer, 4096, bytes.length).set(bytes);
  const okExports = {
    air_style_svg_paint_abi_version: () => 1,
    air_style_svg_paint_ptr: () => 4096,
    air_style_svg_paint_len: () => bytes.length,
  };
  const raw = readSessionSgp1Bytes(okExports, mem, 7);
  assert.ok(raw instanceof Uint8Array && raw.byteLength === bytes.length);
  raw[0] ^= 0xff; // mutating returned copy must not touch wasm memory
  assert.equal(new Uint8Array(mem.buffer)[4096], bytes[0]);
  const decoded = readSessionSgp1(okExports, mem, 7);
  assert.equal(decoded.nodeCount, 2);
  const zeroExports = { ...okExports, air_style_svg_paint_len: () => 0, air_style_svg_paint_ptr: () => 0 };
  assert.equal(readSessionSgp1Bytes(zeroExports, mem, 7), null);
  const badAbi = { ...okExports, air_style_svg_paint_abi_version: () => 2 };
  assert.throws(() => readSessionSgp1Bytes(badAbi, mem, 7), Sgp1DecodeError);
});
