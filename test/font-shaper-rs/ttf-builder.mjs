const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
const pushU32 = (arr, v) => { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); };
const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function buildCmapFormat4(segments) {
  const segs = segments.slice();
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 });
  segs.sort((a, b) => a.start - b.start);
  const segCount = segs.length;
  const segCountX2 = segCount * 2;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= segCount) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 2;
  const rangeShift = segCountX2 - searchRange;
  const length = 16 + segCount * 8;

  const sub = bytesOf((b) => {
    pushU16(b, 4);
    pushU16(b, length);
    pushU16(b, 0);
    pushU16(b, segCountX2);
    pushU16(b, searchRange);
    pushU16(b, entrySelector);
    pushU16(b, rangeShift);
    for (const s of segs) pushU16(b, s.end);
    pushU16(b, 0);
    for (const s of segs) pushU16(b, s.start);
    for (const s of segs) pushI16(b, s.delta);
    for (let i = 0; i < segCount; i += 1) pushU16(b, 0);
  });

  return bytesOf((b) => {
    pushU16(b, 0);
    pushU16(b, 2);
    pushU16(b, 0);
    pushU16(b, 3);
    pushU32(b, 20);
    pushU16(b, 3);
    pushU16(b, 1);
    pushU32(b, 20);
    b.push(...sub);
  });
}

function segmentsFromMappings(mappings) {
  const sorted = Array.from(mappings).sort((a, b) => a.cp - b.cp);
  const segs = [];
  let cur = null;
  for (const m of sorted) {
    if (m.cp === 0xffff || m.cp < 0 || m.cp > 0xffff) continue;
    const delta = (m.glyphId - m.cp) & 0xffff;
    const signedDelta = delta >= 0x8000 ? delta - 0x10000 : delta;
    if (cur && cur.end + 1 === m.cp && cur.signedDelta === signedDelta) {
      cur.end = m.cp;
    } else {
      cur = { start: m.cp, end: m.cp, delta: signedDelta, signedDelta };
      segs.push(cur);
    }
  }
  return segs;
}

function buildKernFormat0(glyphPairs) {
  const pairs = glyphPairs
    .map(([l, r, units]) => [l, r, units])
    .sort((a, b) => (a[0] * 65536 + a[1]) - (b[0] * 65536 + b[1]));
  return bytesOf((b) => {
    pushU16(b, 0);
    pushU16(b, 1);
    pushU16(b, 0);
    pushU16(b, 14 + pairs.length * 6);
    pushU16(b, 1);
    pushU16(b, pairs.length);
    let entrySelector = 0;
    while ((1 << (entrySelector + 1)) <= pairs.length) entrySelector += 1;
    pushU16(b, (1 << entrySelector) * 6);
    pushU16(b, entrySelector);
    pushU16(b, pairs.length * 6 - (1 << entrySelector) * 6);
    for (const [l, r, v] of pairs) {
      pushU16(b, l);
      pushU16(b, r);
      pushI16(b, v);
    }
  });
}

function assembleSfnt(tables, absoluteBase) {
  const sorted = tables.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = sorted.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const totalSize = headerSize + sorted.reduce((s, [, data]) => s + ((data.length + 3) & ~3), 0);
  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);

  let offset = absoluteBase + headerSize;
  sorted.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    out.set(ascii(tag), rec);
    dv.setUint32(rec + 4, 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, data.length);
    out.set(data, offset - absoluteBase);
    offset += (data.length + 3) & ~3;
  });
  return out;
}

export function buildCustomTtf(options = {}) {
  const unitsPerEm = options.unitsPerEm || 1000;
  const ascender = options.ascender !== undefined ? options.ascender : 800;
  const descender = options.descender !== undefined ? options.descender : -200;
  const lineGap = options.lineGap !== undefined ? options.lineGap : 0;
  const glyph0Advance = options.glyph0Advance !== undefined ? options.glyph0Advance : 500;
  const charAdvances = options.charAdvances || {};
  const kernUnits = options.kernUnits || {};

  const codePoints = Object.keys(charAdvances).map((k) => {
    if (k.length === 1) return k.codePointAt(0);
    const n = Number(k);
    return Number.isInteger(n) && n > 0 ? n : k.codePointAt(0);
  });
  const uniqueCps = Array.from(new Set(codePoints)).filter((cp) => cp > 0 && cp <= 0xffff && cp !== 0xffff).sort((a, b) => a - b);

  const cpToGlyph = new Map();
  const glyphAdvances = [glyph0Advance];
  for (const cp of uniqueCps) {
    const gid = glyphAdvances.length;
    cpToGlyph.set(cp, gid);
    glyphAdvances.push(Number(charAdvances[cp] !== undefined ? charAdvances[cp] : charAdvances[String.fromCodePoint(cp)]));
  }
  const numGlyphs = glyphAdvances.length;

  const cmap = buildCmapFormat4(segmentsFromMappings(uniqueCps.map((cp) => ({ cp, glyphId: cpToGlyph.get(cp) }))));

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, ascender); pushI16(b, descender); pushI16(b, lineGap);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, numGlyphs);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, numGlyphs);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    for (const adv of glyphAdvances) { pushU16(b, adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= numGlyphs; i += 1) pushU16(b, 0);
  });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
  ];

  const kernEntries = [];
  for (const key of Object.keys(kernUnits)) {
    const parts = key.split(',');
    if (parts.length !== 2) continue;
    const leftCp = parts[0].length === 1 && !/^\d+$/.test(parts[0]) ? parts[0].codePointAt(0) : Number(parts[0]);
    const rightCp = parts[1].length === 1 && !/^\d+$/.test(parts[1]) ? parts[1].codePointAt(0) : Number(parts[1]);
    const lg = cpToGlyph.get(leftCp) || 0;
    const rg = cpToGlyph.get(rightCp) || 0;
    kernEntries.push([lg, rg, Number(kernUnits[key])]);
  }
  if (kernEntries.length > 0) tables.push(['kern', buildKernFormat0(kernEntries)]);

  return assembleSfnt(tables, 0);
}

export function buildTtc(sfntList) {
  const headerSize = 12 + sfntList.length * 4;
  const offsets = [];
  let cursor = headerSize;
  for (const sfnt of sfntList) {
    offsets.push(cursor);
    cursor += (sfnt.length + 3) & ~3;
  }
  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);
  out.set(ascii('ttcf'), 0);
  dv.setUint32(4, 0x00010000);
  dv.setUint32(8, sfntList.length);

  sfntList.forEach((sfnt, idx) => {
    const base = offsets[idx];
    dv.setUint32(12 + idx * 4, base);
    const relocated = assembleSfnt(extractTables(sfnt), base);
    out.set(relocated, base);
  });
  return out;
}

function extractTables(sfnt) {
  const dv = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const numTables = dv.getUint16(4, false);
  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(sfnt[rec], sfnt[rec + 1], sfnt[rec + 2], sfnt[rec + 3]);
    const offset = dv.getUint32(rec + 8, false);
    const length = dv.getUint32(rec + 12, false);
    tables.push([tag, sfnt.slice(offset, offset + length)]);
  }
  return tables;
}

export function buildHudFixtureFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 100,
    glyph0Advance: 500,
    charAdvances: {
      '0': 600, '1': 600, '2': 600, '3': 600, '4': 600,
      '5': 600, '6': 600, '7': 600, '8': 600, '9': 600,
      ':': 300,
      A: 700,
      V: 750,
      a: 480,
      v: 500,
      ' ': 250,
      中: 1000,
      文: 1000,
      字: 1000,
    },
    kernUnits: {
      'A,V': -80,
      'V,A': -60,
      '中,文': -40,
    },
  });
}
