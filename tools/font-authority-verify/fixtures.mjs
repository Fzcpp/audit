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

function buildGsubLigaTable(cpToGlyph, ligatures) {
  const u16 = (v) => [(v >>> 8) & 0xff, v & 0xff];
  const gidOf = (ch) => {
    const cp = typeof ch === 'number' ? ch : String(ch).codePointAt(0);
    return cpToGlyph.get(cp) || 0;
  };

  const byFirst = new Map();
  for (const lig of ligatures) {
    const firstGid = gidOf(lig.components[0]);
    if (!byFirst.has(firstGid)) byFirst.set(firstGid, []);
    byFirst.get(firstGid).push(lig);
  }
  const firstGids = Array.from(byFirst.keys()).sort((a, b) => a - b);

  const lookupDefs = firstGids.map((firstGid) => {
    const group = byFirst.get(firstGid);
    const coverage = Uint8Array.from([...u16(1), ...u16(1), ...u16(firstGid)]);
    const ligSets = group.map((lig) => {
      const compGids = lig.components.slice(1).map(gidOf);
      const ligGid = gidOf(lig.result);
      const ligRecord = Uint8Array.from([...u16(ligGid), ...u16(compGids.length + 1), ...compGids.map((g) => g)]);
      return Uint8Array.from([...u16(1), ...u16(4), ...ligRecord]);
    });
    const headerBytes = 2 + ligSets.length * 2;
    const offsets = [];
    let cur = headerBytes;
    for (const s of ligSets) {
      offsets.push(cur);
      cur += s.length;
    }
    const ligSetList = new Uint8Array(cur);
    const ld = new DataView(ligSetList.buffer);
    ld.setUint16(0, ligSets.length, false);
    offsets.forEach((o, i) => ld.setUint16(2 + i * 2, o, false));
    let writePos = headerBytes;
    ligSets.forEach((s) => {
      ligSetList.set(s, writePos);
      writePos += s.length;
    });

    const subtable = new Uint8Array(8 + coverage.length + ligSetList.length);
    const sdv = new DataView(subtable.buffer);
    sdv.setUint16(0, 1, false);
    sdv.setUint16(2, 8, false);
    sdv.setUint16(4, 1, false);
    sdv.setUint16(6, 8 + coverage.length, false);
    subtable.set(coverage, 8);
    subtable.set(ligSetList, 8 + coverage.length);

    const lookup = new Uint8Array(8 + subtable.length);
    const lkd = new DataView(lookup.buffer);
    lkd.setUint16(0, 4, false);
    lkd.setUint16(2, 0, false);
    lkd.setUint16(4, 1, false);
    lkd.setUint16(6, 8, false);
    lookup.set(subtable, 8);
    return lookup;
  });

  const scriptTable = Uint8Array.from([
    ...u16(4), ...u16(0),
    ...u16(0), ...u16(0xffff), ...u16(1), ...u16(0),
  ]);
  const scriptList = Uint8Array.from([
    ...u16(1), ...ascii('DFLT'), ...u16(8),
    ...scriptTable,
  ]);

  const featureListHeaderSize = 2 + 6;
  const fBytes = Uint8Array.from([
    ...u16(0), ...u16(lookupDefs.length), ...lookupDefs.map((_, idx) => u16(idx)).flat(),
  ]);
  const featureList = Uint8Array.from([
    ...u16(1), ...ascii('liga'), ...u16(featureListHeaderSize),
    ...fBytes,
  ]);

  const lookupListHeader = 2 + lookupDefs.length * 2;
  const lookupListSize = lookupListHeader + lookupDefs.reduce((s, l) => s + l.length, 0);
  const lookupList = new Uint8Array(lookupListSize);
  const lldv = new DataView(lookupList.buffer);
  lldv.setUint16(0, lookupDefs.length, false);
  let lOff = lookupListHeader;
  lookupDefs.forEach((l, i) => {
    lldv.setUint16(2 + i * 2, lOff, false);
    lookupList.set(l, lOff);
    lOff += l.length;
  });

  const scriptListOffset = 10;
  const featureListOffset = scriptListOffset + scriptList.length;
  const lookupListOffset = featureListOffset + featureList.length;
  const gsub = new Uint8Array(lookupListOffset + lookupList.length);
  const gdv = new DataView(gsub.buffer);
  gdv.setUint16(0, 1, false);
  gdv.setUint16(2, 0, false);
  gdv.setUint16(4, scriptListOffset, false);
  gdv.setUint16(6, featureListOffset, false);
  gdv.setUint16(8, lookupListOffset, false);
  gsub.set(scriptList, scriptListOffset);
  gsub.set(featureList, featureListOffset);
  gsub.set(lookupList, lookupListOffset);
  return gsub;
}

function keyToCodePoint(key) {
  if (typeof key !== 'string') return Number(key);
  if (key.length === 1) return key.codePointAt(0);
  const n = Number(key);
  return Number.isInteger(n) && n > 0 ? n : key.codePointAt(0);
}

function buildCustomTtf(options = {}) {
  const unitsPerEm = options.unitsPerEm || 1000;
  const ascender = options.ascender !== undefined ? options.ascender : 800;
  const descender = options.descender !== undefined ? options.descender : -200;
  const lineGap = options.lineGap !== undefined ? options.lineGap : 0;
  const glyph0Advance = options.glyph0Advance !== undefined ? options.glyph0Advance : 500;
  const charAdvances = options.charAdvances || {};
  const kernUnits = options.kernUnits || {};
  const gsubLigatures = options.gsubLigatures || null;

  const cpAdvances = new Map();
  for (const key of Object.keys(charAdvances)) {
    const cp = keyToCodePoint(key);
    if (cp > 0 && cp <= 0xffff && cp !== 0xffff) cpAdvances.set(cp, Number(charAdvances[key]));
  }
  const uniqueCps = Array.from(cpAdvances.keys()).sort((a, b) => a - b);

  const cpToGlyph = new Map();
  const glyphAdvances = [glyph0Advance];
  for (const cp of uniqueCps) {
    const gid = glyphAdvances.length;
    cpToGlyph.set(cp, gid);
    glyphAdvances.push(cpAdvances.get(cp));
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
    const leftCp = keyToCodePoint(parts[0]);
    const rightCp = keyToCodePoint(parts[1]);
    const lg = cpToGlyph.get(leftCp) || 0;
    const rg = cpToGlyph.get(rightCp) || 0;
    kernEntries.push([lg, rg, Number(kernUnits[key])]);
  }
  if (kernEntries.length > 0) tables.push(['kern', buildKernFormat0(kernEntries)]);
  if (gsubLigatures && gsubLigatures.length > 0) {
    tables.push(['GSUB', buildGsubLigaTable(cpToGlyph, gsubLigatures)]);
  }

  return assembleSfnt(tables, 0);
}

export function buildLatinCjkFixtureFont() {
  const charAdvances = {};
  for (let cp = 0x20; cp <= 0x7e; cp += 1) charAdvances[String.fromCodePoint(cp)] = 600;
  Object.assign(charAdvances, {
    ' ': 250,
    ':': 300,
    A: 700,
    V: 750,
    e: 500,
    中: 1000,
    文: 1000,
    字: 1000,
    测: 1000,
    试: 1000,
  });
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 100,
    glyph0Advance: 500,
    charAdvances,
    kernUnits: {
      'A,V': -80,
      'V,A': -60,
      '中,文': -40,
      'T,e': -50,
    },
  });
}

export function buildLigaFixtureFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    glyph0Advance: 500,
    charAdvances: {
      f: 500,
      i: 300,
      l: 300,
      A: 700,
      V: 700,
      '0': 600,
      '1': 600,
      e: 500,
      ' ': 250,
      'ﬁ': 500,
      'ﬀ': 500,
      'ﬂ': 500,
    },
    gsubLigatures: [
      { components: ['f', 'i'], result: 'ﬁ' },
      { components: ['f', 'f'], result: 'ﬀ' },
      { components: ['f', 'l'], result: 'ﬂ' },
    ],
  });
}

export const FIXTURE_FONTS = Object.freeze({
  'latin-cjk': Object.freeze({
    id: 'fixture-latin-cjk',
    kind: 'pure-byte-fixture',
    label: 'pure-byte Latin+CJK+kerning fixture font',
    build: buildLatinCjkFixtureFont,
    fontSizePx: 16,
    faceIndex: 0,
    fontKey: 'fixture-latin-cjk',
    fontKeyId: 1,
  }),
  liga: Object.freeze({
    id: 'fixture-liga',
    kind: 'pure-byte-fixture',
    label: 'pure-byte GSUB liga feature fixture font',
    build: buildLigaFixtureFont,
    fontSizePx: 16,
    faceIndex: 0,
    fontKey: 'fixture-liga',
    fontKeyId: 2,
  }),
});
