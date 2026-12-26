import {
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_SECTION_ALIGN,
  SECTION_KIND,
  encodeAirHeader,
  encodeDirEntry,
} from '../air-contracts/abi.mjs';
import { airError, AIR_ERROR_CODES } from './errors.mjs';
import { toByteView } from './strings.mjs';
import { encodeSection } from './sections.mjs';

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

function sectionEntriesFromInput(input) {
  if (input === undefined || input === null) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage expects { sections, meta? }');
  }
  const entries = [];

  if (input.sections !== undefined) {
    if (!Array.isArray(input.sections)) {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections must be an array');
    }
    for (let i = 0; i < input.sections.length; i++) {
      const s = input.sections[i];
      if (!s || typeof s !== 'object') {
        throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}] must be an object`);
      }
      if ('bytes' in s) {
        entries.push({
          kind: s.kind,
          bytes: toByteView(s.bytes, `sections[${i}].bytes`),
          itemCount: s.itemCount ?? 0,
          aux: s.aux ?? 0,
        });
      } else {
        const enc = encodeSection(s.kind, s.value);
        entries.push({ kind: s.kind, bytes: enc.bytes, itemCount: enc.itemCount, aux: s.aux ?? 0 });
      }
    }
  }

  if (input.meta !== undefined) {
    const enc = encodeSection(SECTION_KIND.META, input.meta);
    entries.push({ kind: SECTION_KIND.META, bytes: enc.bytes, itemCount: enc.itemCount, aux: 0 });
  }

  return entries;
}

export function encodeAirPackage(input) {
  const entries = sectionEntriesFromInput(input);
  const seen = new Set();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!Number.isInteger(e.kind)) {
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `sections[${i}].kind must be an integer, got ${String(e.kind)}`);
    }
    if (seen.has(e.kind)) {
      throw airError(AIR_ERROR_CODES.DUPLICATE_KIND, `duplicate section kind ${e.kind} in encodeAirPackage input`);
    }
    seen.add(e.kind);
    const bytes = toByteView(e.bytes, `sections[${i}].bytes`);
    e.bytes = bytes;
    if (!Number.isInteger(e.itemCount) || e.itemCount < 0 || e.itemCount > 0xffffffff) {
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `sections[${i}].itemCount must be a uint32, got ${String(e.itemCount)}`);
    }
    if (!Number.isInteger(e.aux) || e.aux < 0 || e.aux > 0xffffffff) {
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `sections[${i}].aux must be a uint32, got ${String(e.aux)}`);
    }
    if (bytes.byteLength > 0xffffffff) {
      throw airError(AIR_ERROR_CODES.BAD_VALUE, `sections[${i}] byteLength exceeds uint32`);
    }
  }

  const flags = input && Number.isInteger(input.flags) ? input.flags : 0;
  const sectionCount = entries.length;
  const dirEnd = AIR_HEADER_BYTES + sectionCount * AIR_DIR_ENTRY_BYTES;

  let cursor = dirEnd;
  for (const e of entries) {
    cursor = alignUp(cursor, AIR_SECTION_ALIGN);
    e.offset = cursor;
    cursor += e.bytes.byteLength;
  }
  const total = entries.length === 0 ? dirEnd : cursor;

  const out = new Uint8Array(total);
  out.set(encodeAirHeader(sectionCount, flags), 0);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    out.set(
      encodeDirEntry({
        kind: e.kind,
        offset: e.offset,
        byteLength: e.bytes.byteLength,
        itemCount: e.itemCount,
        aux: e.aux,
      }),
      AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES,
    );
    out.set(e.bytes, e.offset);
  }
  return out;
}
