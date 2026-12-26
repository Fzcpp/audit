/**
 * Synthetic OpenType/TrueType/TTC byte builders for air-font-stack tests.
 * Pure Node test helper (not part of src/). No system fonts are read.
 */

function setU16(buf, offset, value) {
  buf[offset] = (value >>> 8) & 0xFF;
  buf[offset + 1] = value & 0xFF;
}

function setU32(buf, offset, value) {
  buf[offset] = (value >>> 24) & 0xFF;
  buf[offset + 1] = (value >>> 16) & 0xFF;
  buf[offset + 2] = (value >>> 8) & 0xFF;
  buf[offset + 3] = value & 0xFF;
}

function asciiTag(tag) {
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) bytes[i] = tag.charCodeAt(i);
  return bytes;
}

export function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function buildFormat0Subtable(map) {
  const data = new Uint8Array(262);
  setU16(data, 0, 0);
  setU16(data, 2, 262);
  setU16(data, 4, 0);
  for (const [cp, glyph] of Object.entries(map)) {
    const code = Number(cp);
    if (code >= 0 && code <= 0xFF) data[6 + code] = glyph & 0xFF;
  }
  return data;
}

export function buildFormat6Subtable(firstCode, glyphs) {
  const length = 10 + glyphs.length * 2;
  const data = new Uint8Array(length);
  setU16(data, 0, 6);
  setU16(data, 2, length);
  setU16(data, 4, 0);
  setU16(data, 6, firstCode);
  setU16(data, 8, glyphs.length);
  glyphs.forEach((glyph, index) => setU16(data, 10 + index * 2, glyph));
  return data;
}

export function buildFormat4Subtable({ segments = [], glyphIdArray = [] } = {}) {
  const all = segments.slice();
  if (!all.some((segment) => segment.end === 0xFFFF)) {
    all.push({ start: 0xFFFF, end: 0xFFFF, delta: 1 });
  }
  const segCount = all.length;
  const headerEnd = 16 + 8 * segCount;
  const extraGlyphs = [];
  const rangeOffsets = new Array(segCount).fill(0);
  all.forEach((segment, index) => {
    if (Array.isArray(segment.glyphs)) {
      const glyphStart = headerEnd + extraGlyphs.length * 2;
      const rangeEntry = 16 + 6 * segCount + index * 2;
      rangeOffsets[index] = glyphStart - rangeEntry;
      for (const glyph of segment.glyphs) extraGlyphs.push(glyph);
    }
  });
  const length = headerEnd + extraGlyphs.length * 2;
  const data = new Uint8Array(length);
  setU16(data, 0, 4);
  setU16(data, 2, length);
  setU16(data, 4, 0);
  setU16(data, 6, segCount * 2);
  let p = 14;
  for (const segment of all) {
    setU16(data, p, segment.end);
    p += 2;
  }
  p += 2;
  for (const segment of all) {
    setU16(data, p, segment.start);
    p += 2;
  }
  for (const segment of all) {
    setU16(data, p, (Array.isArray(segment.glyphs) ? 0 : (segment.delta ?? 0)) & 0xFFFF);
    p += 2;
  }
  for (let i = 0; i < segCount; i += 1) {
    setU16(data, p, rangeOffsets[i]);
    p += 2;
  }
  extraGlyphs.forEach((glyph, index) => setU16(data, headerEnd + index * 2, glyph));
  const trailing = glyphIdArray.length > 0 ? glyphIdArray.length * 2 : 0;
  if (trailing > 0) {
    const extended = new Uint8Array(length + trailing);
    extended.set(data, 0);
    glyphIdArray.forEach((glyph, index) => setU16(extended, length + index * 2, glyph));
    return extended;
  }
  return data;
}

export function buildFormat4Map(map) {
  const segments = Object.entries(map).map(([cp, glyph]) => {
    const code = Number(cp);
    return { start: code, end: code, delta: (glyph - code) & 0xFFFF };
  });
  segments.sort((a, b) => a.start - b.start);
  return buildFormat4Subtable({ segments });
}

function buildGroupSubtable(format, groups) {
  const length = 16 + groups.length * 12;
  const data = new Uint8Array(length);
  setU16(data, 0, format);
  setU16(data, 2, 0);
  setU32(data, 4, length);
  setU32(data, 8, 0);
  setU32(data, 12, groups.length);
  groups.forEach((group, index) => {
    const p = 16 + index * 12;
    setU32(data, p, group.start);
    setU32(data, p + 4, group.end);
    setU32(data, p + 8, group.startGlyph);
  });
  return data;
}

export function buildFormat12Subtable(groups) {
  return buildGroupSubtable(12, groups);
}

export function buildFormat13Subtable(groups) {
  return buildGroupSubtable(13, groups);
}

export function buildCmapTable(subtables) {
  const headerSize = 4 + subtables.length * 8;
  let total = headerSize;
  const offsets = subtables.map((subtable) => {
    const offset = total;
    total += subtable.data.length;
    return offset;
  });
  const data = new Uint8Array(total);
  setU16(data, 0, 0);
  setU16(data, 2, subtables.length);
  subtables.forEach((subtable, index) => {
    const p = 4 + index * 8;
    setU16(data, p, subtable.platform);
    setU16(data, p + 2, subtable.encoding);
    setU32(data, p + 4, offsets[index]);
    data.set(subtable.data, offsets[index]);
  });
  return data;
}

export function buildSfnt(tables) {
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let cursor = headerSize;
  const records = tables.map((table) => {
    const aligned = (cursor + 3) & ~3;
    const record = { tag: table.tag, offset: aligned, length: table.data.length };
    cursor = aligned + table.data.length;
    return record;
  });
  const data = new Uint8Array(cursor);
  setU32(data, 0, 0x00010000);
  setU16(data, 4, numTables);
  records.forEach((record, index) => {
    const p = 12 + index * 16;
    data.set(asciiTag(record.tag), p);
    setU32(data, p + 4, 0);
    setU32(data, p + 8, record.offset);
    setU32(data, p + 12, record.length);
    data.set(tables[index].data, record.offset);
  });
  return data;
}

export function buildCmapFont(subtables) {
  return buildSfnt([{ tag: 'cmap', data: buildCmapTable(subtables) }]);
}

export function buildTtc(fonts) {
  const numFonts = fonts.length;
  let cursor = 12 + numFonts * 4;
  const offsets = fonts.map((font) => {
    const aligned = (cursor + 3) & ~3;
    cursor = aligned + font.length;
    return aligned;
  });
  const data = new Uint8Array(cursor);
  data.set(asciiTag('ttcf'), 0);
  setU32(data, 4, 0x00010000);
  setU32(data, 8, numFonts);
  offsets.forEach((offset, index) => {
    setU32(data, 12 + index * 4, offset);
    const copy = fonts[index].slice();
    const numTables = (copy[4] << 8) | copy[5];
    for (let i = 0; i < numTables; i += 1) {
      const p = 12 + i * 16 + 8;
      const tableOffset = ((copy[p] << 24) | (copy[p + 1] << 16) | (copy[p + 2] << 8) | copy[p + 3]) >>> 0;
      setU32(copy, p, tableOffset + offset);
    }
    data.set(copy, offset);
  });
  return data;
}
