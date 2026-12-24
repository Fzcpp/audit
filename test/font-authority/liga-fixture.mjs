import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';

function u16(v) {
  return [(v >>> 8) & 0xff, v & 0xff];
}

function ascii(s) {
  return Array.from(s, (c) => c.charCodeAt(0));
}

function extractTables(sfnt) {
  const dv = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const numTables = dv.getUint16(4, false);
  const out = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(sfnt[rec], sfnt[rec + 1], sfnt[rec + 2], sfnt[rec + 3]);
    out.push({
      tag,
      checkSum: dv.getUint32(rec + 4, false),
      data: sfnt.slice(dv.getUint32(rec + 8, false), dv.getUint32(rec + 8, false) + dv.getUint32(rec + 12, false)),
    });
  }
  return out;
}

function glyphIdForCp(cmapBytes, cp) {
  const dv = new DataView(cmapBytes.buffer, cmapBytes.byteOffset, cmapBytes.byteLength);
  const numSub = dv.getUint16(2, false);
  for (let s = 0; s < numSub; s += 1) {
    const off = dv.getUint32(4 + s * 8 + 4, false);
    const format = dv.getUint16(off, false);
    if (format !== 4) continue;
    const segCount = dv.getUint16(off + 6, false) >>> 1;
    for (let i = 0; i < segCount; i += 1) {
      const endCode = dv.getUint16(off + 14 + i * 2, false);
      const startCode = dv.getUint16(off + 16 + segCount * 2 + i * 2, false);
      if (cp >= startCode && cp <= endCode) {
        const delta = dv.getInt16(off + 16 + segCount * 4 + i * 2, false);
        const ro = dv.getUint16(off + 16 + segCount * 6 + i * 2, false);
        if (ro === 0) return (cp + delta) & 0xffff;
        const pos = off + 16 + segCount * 6 + i * 2 + ro + (cp - startCode) * 2;
        return (dv.getUint16(pos, false) + delta) & 0xffff;
      }
    }
  }
  return 0;
}

function assembleTables(tables) {
  const sorted = tables.slice().sort((a, b) => (a.tag < b.tag ? -1 : (a.tag > b.tag ? 1 : 0)));
  const numTables = sorted.length;
  let entrySelector = 0;
  while ((1 << (entrySelector + 1)) <= numTables) entrySelector += 1;
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const headerSize = 12 + numTables * 16;
  const totalSize = headerSize + sorted.reduce((s, t) => s + ((t.data.length + 3) & ~3), 0);
  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);

  let offset = headerSize;
  sorted.forEach((t, i) => {
    const rec = 12 + i * 16;
    out.set(ascii(t.tag), rec);
    dv.setUint32(rec + 4, t.checkSum >>> 0);
    dv.setUint32(rec + 8, offset);
    dv.setUint32(rec + 12, t.data.length);
    out.set(t.data, offset);
    offset += (t.data.length + 3) & ~3;
  });
  return out;
}

export function buildGsubLigaTtf(charAdvances, ligatures) {
  const baseTtf = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    glyph0Advance: 500,
    charAdvances,
  });
  const tables = extractTables(baseTtf);
  const cmap = tables.find((t) => t.tag === 'cmap').data;
  const gidOf = (ch) => glyphIdForCp(cmap, ch.codePointAt(0));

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
      const arr = Uint8Array.from([...u16(1), ...u16(4), ...ligRecord]);
      return arr;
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

  tables.push({ tag: 'GSUB', checkSum: 0, data: gsub });
  return assembleTables(tables);
}
