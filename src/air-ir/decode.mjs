import { toByteView } from './strings.mjs';
import { parseHeader, parseDirectory, decodeSectionBytes, kindName } from './sections.mjs';
import { airError, AIR_ERROR_CODES } from './errors.mjs';

export function decodeAirPackage(bytes) {
  const u8 = toByteView(bytes, 'air package bytes');
  const header = parseHeader(u8);
  const sections = parseDirectory(u8, header.sectionCount);

  const byKind = new Map();
  for (const s of sections) byKind.set(s.kind, s);

  function getSection(kind) {
    const entry = byKind.get(kind);
    if (!entry) return null;
    const slice = u8.subarray(entry.offset, entry.offset + entry.byteLength);
    const value = decodeSectionBytes(entry.kind, slice, entry.itemCount);
    return {
      kind: entry.kind,
      byteLength: entry.byteLength,
      itemCount: entry.itemCount,
      aux: entry.aux,
      offset: entry.offset,
      value,
    };
  }

  function hasSection(kind) {
    return byKind.has(kind);
  }

  return {
    header,
    sections,
    getSection,
    hasSection,
    kindName,
  };
}
