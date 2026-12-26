import {
  AIR_MAGIC,
  AIR_FORMAT_VERSION,
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_SECTION_ALIGN,
  AIR_HEADER_FIELDS,
  AIR_HEADER_U16,
  AIR_HEADER_U32,
  AIR_DIR_U32,
  SECTION_KIND,
  NODE_RECORD_BYTES,
  NODE_U32,
  ATTR_RECORD_BYTES,
  TEXT_SLOT_RECORD_BYTES,
  AirFormatError,
} from '../air-contracts/abi.mjs';
import { airError, AIR_ERROR_CODES } from './errors.mjs';
import { toByteView, encodeUtf8, decodeUtf8, encodeStrings, decodeStrings } from './strings.mjs';

export const LAYOUT_INIT_RECORD_BYTES = 16;
export const RESOURCE_DESCRIPTOR_BYTES = 24;
export const RESOURCE_DESC_U32 = Object.freeze({
  ID: 0,
  KIND: 1,
  OFFSET: 2,
  BYTE_LENGTH: 3,
  AUX: 4,
  RESERVED: 5,
});

const KNOWN_KINDS = new Set(Object.values(SECTION_KIND));

function assertU32(value, label, offset) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `${label} must be a uint32, got ${String(value)}`, offset);
  }
  return value >>> 0;
}

function assertFiniteNumber(value, label, offset) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `${label} must be a finite number, got ${String(value)}`, offset);
  }
  return value;
}

function viewOf(bytes, label) {
  return toByteView(bytes, label);
}

function dataViewOf(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function checkRecordSection(u8, recordBytes, label, expectedItemCount) {
  if (u8.byteLength % recordBytes !== 0) {
    throw airError(
      AIR_ERROR_CODES.ITEM_COUNT_MISMATCH,
      `${label} byteLength ${u8.byteLength} is not a multiple of record size ${recordBytes}`,
      0,
    );
  }
  if (expectedItemCount !== undefined && expectedItemCount !== null) {
    const derived = u8.byteLength / recordBytes;
    if (derived !== expectedItemCount) {
      throw airError(
        AIR_ERROR_CODES.ITEM_COUNT_MISMATCH,
        `${label} itemCount ${expectedItemCount} !== byteLength/recordBytes ${derived}`,
        0,
      );
    }
  }
}

const NODE_FIELDS = [
  'parent',
  'firstChild',
  'nextSibling',
  'tagId',
  'flags',
  'textStrId',
  'styleClassId',
  'attrStart',
  'attrCount',
  'aux',
];

export function encodeNodes(nodes) {
  if (!Array.isArray(nodes)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeNodes expects an array of node records');
  }
  const out = new Uint8Array(nodes.length * NODE_RECORD_BYTES);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n || typeof n !== 'object') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `nodes[${i}] must be an object`, i * NODE_RECORD_BYTES);
    }
    const base = i * NODE_RECORD_BYTES;
    for (let f = 0; f < 10; f++) {
      const key = NODE_FIELDS[f];
      const v = assertU32(n[key] ?? 0, `nodes[${i}].${key}`, base + f * 4);
      dv.setUint32(base + f * 4, v, true);
    }
  }
  return out;
}

export function decodeNodes(bytes, expectedItemCount) {
  const u8 = viewOf(bytes, 'nodes bytes');
  checkRecordSection(u8, NODE_RECORD_BYTES, 'NODES', expectedItemCount);
  const dv = dataViewOf(u8);
  const count = u8.byteLength / NODE_RECORD_BYTES;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * NODE_RECORD_BYTES;
    const rec = {};
    for (let f = 0; f < 10; f++) {
      rec[NODE_FIELDS[f]] = dv.getUint32(base + f * 4, true);
    }
    out[i] = rec;
  }
  return out;
}

export function encodeAttrs(attrs) {
  if (!Array.isArray(attrs)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAttrs expects an array of attr records');
  }
  const out = new Uint8Array(attrs.length * ATTR_RECORD_BYTES);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i];
    if (!a || typeof a !== 'object') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `attrs[${i}] must be an object`, i * ATTR_RECORD_BYTES);
    }
    const base = i * ATTR_RECORD_BYTES;
    dv.setUint32(base, assertU32(a.nameStrId ?? 0, `attrs[${i}].nameStrId`, base), true);
    dv.setUint32(base + 4, assertU32(a.valueStrId ?? 0, `attrs[${i}].valueStrId`, base + 4), true);
  }
  return out;
}

export function decodeAttrs(bytes, expectedItemCount) {
  const u8 = viewOf(bytes, 'attrs bytes');
  checkRecordSection(u8, ATTR_RECORD_BYTES, 'ATTRS', expectedItemCount);
  const dv = dataViewOf(u8);
  const count = u8.byteLength / ATTR_RECORD_BYTES;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * ATTR_RECORD_BYTES;
    out[i] = {
      nameStrId: dv.getUint32(base, true),
      valueStrId: dv.getUint32(base + 4, true),
    };
  }
  return out;
}

export function encodeTextSlots(slots) {
  if (!Array.isArray(slots)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeTextSlots expects an array of text slot records');
  }
  const out = new Uint8Array(slots.length * TEXT_SLOT_RECORD_BYTES);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (!s || typeof s !== 'object') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `textSlots[${i}] must be an object`, i * TEXT_SLOT_RECORD_BYTES);
    }
    const base = i * TEXT_SLOT_RECORD_BYTES;
    dv.setUint32(base, assertU32(s.nodeIdx ?? 0, `textSlots[${i}].nodeIdx`, base), true);
    dv.setUint32(base + 4, assertU32(s.slotKind ?? 0, `textSlots[${i}].slotKind`, base + 4), true);
    dv.setUint32(base + 8, assertU32(s.strId ?? 0, `textSlots[${i}].strId`, base + 8), true);
    dv.setUint32(base + 12, assertU32(s.flags ?? 0, `textSlots[${i}].flags`, base + 12), true);
  }
  return out;
}

export function decodeTextSlots(bytes, expectedItemCount) {
  const u8 = viewOf(bytes, 'text slots bytes');
  checkRecordSection(u8, TEXT_SLOT_RECORD_BYTES, 'TEXT_SLOTS', expectedItemCount);
  const dv = dataViewOf(u8);
  const count = u8.byteLength / TEXT_SLOT_RECORD_BYTES;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * TEXT_SLOT_RECORD_BYTES;
    out[i] = {
      nodeIdx: dv.getUint32(base, true),
      slotKind: dv.getUint32(base + 4, true),
      strId: dv.getUint32(base + 8, true),
      flags: dv.getUint32(base + 12, true),
    };
  }
  return out;
}

export function encodeLayoutInit(layouts) {
  if (!Array.isArray(layouts)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeLayoutInit expects an array of {x,y,w,h} records');
  }
  const out = new Uint8Array(layouts.length * LAYOUT_INIT_RECORD_BYTES);
  const dv = new DataView(out.buffer);
  const keys = ['x', 'y', 'w', 'h'];
  for (let i = 0; i < layouts.length; i++) {
    const r = layouts[i];
    if (!r || typeof r !== 'object') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `layouts[${i}] must be an object`, i * LAYOUT_INIT_RECORD_BYTES);
    }
    const base = i * LAYOUT_INIT_RECORD_BYTES;
    for (let f = 0; f < 4; f++) {
      const v = assertFiniteNumber(r[keys[f]], `layouts[${i}].${keys[f]}`, base + f * 4);
      dv.setFloat32(base + f * 4, v, true);
    }
  }
  return out;
}

export function decodeLayoutInit(bytes, expectedItemCount) {
  const u8 = viewOf(bytes, 'layout init bytes');
  checkRecordSection(u8, LAYOUT_INIT_RECORD_BYTES, 'LAYOUT_INIT', expectedItemCount);
  const dv = dataViewOf(u8);
  const count = u8.byteLength / LAYOUT_INIT_RECORD_BYTES;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * LAYOUT_INIT_RECORD_BYTES;
    out[i] = {
      x: dv.getFloat32(base, true),
      y: dv.getFloat32(base + 4, true),
      w: dv.getFloat32(base + 8, true),
      h: dv.getFloat32(base + 12, true),
    };
  }
  return out;
}

export function encodeMeta(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    throw airError(AIR_ERROR_CODES.BAD_JSON, `meta is not JSON-serializable: ${String(err && err.message ? err.message : err)}`);
  }
  if (typeof text !== 'string') {
    throw airError(AIR_ERROR_CODES.BAD_JSON, 'meta is not JSON-serializable (undefined result)');
  }
  return encodeUtf8(text);
}

export function decodeMeta(bytes) {
  const u8 = viewOf(bytes, 'meta bytes');
  const text = decodeUtf8(u8, 0, u8.byteLength);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw airError(AIR_ERROR_CODES.BAD_JSON, `meta is not valid JSON: ${String(err && err.message ? err.message : err)}`);
  }
}

export function encodeResources(input) {
  if (!input || typeof input !== 'object') {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeResources expects { descriptors, blob }');
  }
  const descriptors = input.descriptors;
  const blob = input.blob === undefined || input.blob === null ? new Uint8Array(0) : toByteView(input.blob, 'resources blob');
  if (!Array.isArray(descriptors)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeResources.descriptors must be an array');
  }
  const count = descriptors.length;
  const headerBytes = 4 + count * RESOURCE_DESCRIPTOR_BYTES;
  const out = new Uint8Array(headerBytes + blob.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, count, true);
  for (let i = 0; i < count; i++) {
    const d = descriptors[i];
    if (!d || typeof d !== 'object') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `descriptors[${i}] must be an object`, 4 + i * RESOURCE_DESCRIPTOR_BYTES);
    }
    const base = 4 + i * RESOURCE_DESCRIPTOR_BYTES;
    dv.setUint32(base + RESOURCE_DESC_U32.ID * 4, assertU32(d.id ?? 0, `descriptors[${i}].id`, base), true);
    dv.setUint32(base + RESOURCE_DESC_U32.KIND * 4, assertU32(d.kind ?? 0, `descriptors[${i}].kind`, base + 4), true);
    dv.setUint32(base + RESOURCE_DESC_U32.OFFSET * 4, assertU32(d.offset ?? 0, `descriptors[${i}].offset`, base + 8), true);
    dv.setUint32(base + RESOURCE_DESC_U32.BYTE_LENGTH * 4, assertU32(d.byteLength ?? 0, `descriptors[${i}].byteLength`, base + 12), true);
    dv.setUint32(base + RESOURCE_DESC_U32.AUX * 4, assertU32(d.aux ?? 0, `descriptors[${i}].aux`, base + 16), true);
    dv.setUint32(base + RESOURCE_DESC_U32.RESERVED * 4, 0, true);
  }
  out.set(blob, headerBytes);
  return out;
}

export function decodeResources(bytes, expectedItemCount) {
  const u8 = viewOf(bytes, 'resources bytes');
  if (u8.byteLength < 4) {
    throw airError(AIR_ERROR_CODES.SECTION_TOO_SMALL, `resources section too small: ${u8.byteLength} < 4`, 0);
  }
  const dv = dataViewOf(u8);
  const count = dv.getUint32(0, true);
  const headerBytes = 4 + count * RESOURCE_DESCRIPTOR_BYTES;
  if (headerBytes > u8.byteLength) {
    throw airError(AIR_ERROR_CODES.TRUNCATED, `resources descriptor table needs ${headerBytes} bytes, section has ${u8.byteLength}`, 0);
  }
  if (expectedItemCount !== undefined && expectedItemCount !== null && expectedItemCount !== count) {
    throw airError(
      AIR_ERROR_CODES.ITEM_COUNT_MISMATCH,
      `resources itemCount ${expectedItemCount} !== descriptor count ${count}`,
      0,
    );
  }
  const descriptors = new Array(count);
  const ranges = [];
  for (let i = 0; i < count; i++) {
    const base = 4 + i * RESOURCE_DESCRIPTOR_BYTES;
    const id = dv.getUint32(base + RESOURCE_DESC_U32.ID * 4, true);
    const kind = dv.getUint32(base + RESOURCE_DESC_U32.KIND * 4, true);
    const offset = dv.getUint32(base + RESOURCE_DESC_U32.OFFSET * 4, true);
    const byteLength = dv.getUint32(base + RESOURCE_DESC_U32.BYTE_LENGTH * 4, true);
    const aux = dv.getUint32(base + RESOURCE_DESC_U32.AUX * 4, true);
    const reserved = dv.getUint32(base + RESOURCE_DESC_U32.RESERVED * 4, true);
    if (reserved !== 0) {
      throw airError(AIR_ERROR_CODES.RESERVED_NONZERO, `resources descriptor ${i} reserved must be 0, got ${reserved}`, base + RESOURCE_DESC_U32.RESERVED * 4);
    }
    const absStart = headerBytes + offset;
    const absEnd = absStart + byteLength;
    if (absEnd > u8.byteLength) {
      throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `resources descriptor ${i} range [${offset}, ${offset + byteLength}) exceeds blob length ${u8.byteLength - headerBytes}`, base + RESOURCE_DESC_U32.OFFSET * 4);
    }
    descriptors[i] = { id, kind, offset, byteLength, aux };
    ranges.push({ i, start: offset, end: offset + byteLength });
  }
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) {
      throw airError(AIR_ERROR_CODES.OVERLAP, `resources descriptors ${sorted[i - 1].i} and ${sorted[i].i} overlap`, 4 + sorted[i].i * RESOURCE_DESCRIPTOR_BYTES);
    }
  }
  const blob = u8.subarray(headerBytes);
  return { descriptors, blob };
}

export { KNOWN_KINDS };

export function kindName(kind) {
  for (const [name, value] of Object.entries(SECTION_KIND)) {
    if (value === kind) return name;
  }
  return `UNKNOWN(${kind})`;
}

export function encodeSection(kind, value) {
  switch (kind) {
    case SECTION_KIND.STRINGS:
      return { bytes: encodeStrings(value), itemCount: value.length };
    case SECTION_KIND.NODES:
      return { bytes: encodeNodes(value), itemCount: value.length };
    case SECTION_KIND.ATTRS:
      return { bytes: encodeAttrs(value), itemCount: value.length };
    case SECTION_KIND.TEXT_SLOTS:
      return { bytes: encodeTextSlots(value), itemCount: value.length };
    case SECTION_KIND.LAYOUT_INIT:
      return { bytes: encodeLayoutInit(value), itemCount: value.length };
    case SECTION_KIND.RESOURCES: {
      const bytes = encodeResources(value);
      return { bytes, itemCount: value.descriptors.length };
    }
    case SECTION_KIND.META:
      return { bytes: encodeMeta(value), itemCount: 1 };
    default:
      if (!KNOWN_KINDS.has(kind)) {
        throw airError(AIR_ERROR_CODES.UNKNOWN_KIND, `unknown section kind ${kind}`);
      }
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `section kind ${kindName(kind)} requires raw bytes for encodeAirPackage`);
  }
}

export function decodeSectionBytes(kind, bytes, itemCount) {
  switch (kind) {
    case SECTION_KIND.STRINGS: {
      const strings = decodeStrings(bytes);
      if (itemCount !== undefined && itemCount !== null && itemCount !== strings.length) {
        throw airError(AIR_ERROR_CODES.ITEM_COUNT_MISMATCH, `STRINGS itemCount ${itemCount} !== string count ${strings.length}`);
      }
      return strings;
    }
    case SECTION_KIND.NODES:
      return decodeNodes(bytes, itemCount);
    case SECTION_KIND.ATTRS:
      return decodeAttrs(bytes, itemCount);
    case SECTION_KIND.TEXT_SLOTS:
      return decodeTextSlots(bytes, itemCount);
    case SECTION_KIND.LAYOUT_INIT:
      return decodeLayoutInit(bytes, itemCount);
    case SECTION_KIND.RESOURCES:
      return decodeResources(bytes, itemCount);
    case SECTION_KIND.META:
      return decodeMeta(bytes);
    default:
      return toByteView(bytes, 'section bytes').slice();
  }
}

export function parseHeader(u8) {
  if (u8.byteLength < AIR_HEADER_BYTES) {
    throw airError(AIR_ERROR_CODES.TRUNCATED, `truncated AIR2 header: ${u8.byteLength} < ${AIR_HEADER_BYTES}`, 0);
  }
  for (let i = 0; i < AIR_MAGIC.length; i++) {
    if (u8[AIR_HEADER_FIELDS.MAGIC + i] !== AIR_MAGIC[i]) {
      throw airError(AIR_ERROR_CODES.BAD_MAGIC, 'bad AIR2 magic (expected ASCII "AIR2")', AIR_HEADER_FIELDS.MAGIC + i);
    }
  }
  const dv = dataViewOf(u8);
  const version = dv.getUint16(AIR_HEADER_U16.VERSION, true);
  const flags = dv.getUint16(AIR_HEADER_U16.FLAGS, true);
  const sectionCount = dv.getUint32(AIR_HEADER_U32.SECTION_COUNT, true);
  const headerBytes = dv.getUint32(AIR_HEADER_U32.HEADER_BYTES, true);
  if (version !== AIR_FORMAT_VERSION) {
    throw airError(AIR_ERROR_CODES.BAD_VERSION, `unsupported AIR format version ${version} (expected ${AIR_FORMAT_VERSION})`, AIR_HEADER_U16.VERSION);
  }
  if (headerBytes !== AIR_HEADER_BYTES) {
    throw airError(AIR_ERROR_CODES.BAD_HEADER_BYTES, `headerBytes ${headerBytes} !== ${AIR_HEADER_BYTES}`, AIR_HEADER_U32.HEADER_BYTES);
  }
  return { version, flags, sectionCount, headerBytes };
}

export function parseDirectory(u8, sectionCount) {
  const dirEnd = AIR_HEADER_BYTES + sectionCount * AIR_DIR_ENTRY_BYTES;
  if (dirEnd > u8.byteLength) {
    throw airError(AIR_ERROR_CODES.TRUNCATED, `truncated directory: need ${dirEnd} bytes, have ${u8.byteLength}`, AIR_HEADER_BYTES);
  }
  const dv = dataViewOf(u8);
  const sections = [];
  const seen = new Set();
  for (let i = 0; i < sectionCount; i++) {
    const base = AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES;
    const kind = dv.getUint32(base + AIR_DIR_U32.KIND, true);
    const offset = dv.getUint32(base + AIR_DIR_U32.OFFSET, true);
    const byteLength = dv.getUint32(base + AIR_DIR_U32.BYTE_LENGTH, true);
    const itemCount = dv.getUint32(base + AIR_DIR_U32.ITEM_COUNT, true);
    const aux = dv.getUint32(base + AIR_DIR_U32.AUX, true);
    const reserved = dv.getUint32(base + AIR_DIR_U32.RESERVED, true);
    if (reserved !== 0) {
      throw airError(AIR_ERROR_CODES.RESERVED_NONZERO, `dir entry ${i} reserved field must be 0, got ${reserved}`, base + AIR_DIR_U32.RESERVED);
    }
    if (!KNOWN_KINDS.has(kind)) {
      throw airError(AIR_ERROR_CODES.UNKNOWN_KIND, `dir entry ${i} kind ${kind} is not a known AIR1 v2 SECTION_KIND`, base + AIR_DIR_U32.KIND);
    }
    if (seen.has(kind)) {
      throw airError(AIR_ERROR_CODES.DUPLICATE_KIND, `duplicate section kind ${kind} (${kindName(kind)}) at dir entry ${i}`, base + AIR_DIR_U32.KIND);
    }
    seen.add(kind);
    sections.push({ kind, offset, byteLength, itemCount, aux });
  }

  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const base = AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES;
    if (s.offset < dirEnd) {
      throw airError(AIR_ERROR_CODES.OVERLAPS_HEADER, `sections[${i}] (kind ${kindName(s.kind)}) offset ${s.offset} overlaps header/directory [0, ${dirEnd})`, base + AIR_DIR_U32.OFFSET);
    }
    if (s.offset % AIR_SECTION_ALIGN !== 0) {
      throw airError(AIR_ERROR_CODES.UNALIGNED, `sections[${i}] offset ${s.offset} not aligned to ${AIR_SECTION_ALIGN}`, base + AIR_DIR_U32.OFFSET);
    }
    if (s.offset + s.byteLength < s.offset) {
      throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `sections[${i}] offset+byteLength overflow`, base + AIR_DIR_U32.OFFSET);
    }
    if (s.offset + s.byteLength > u8.byteLength) {
      throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `sections[${i}] range [${s.offset}, ${s.offset + s.byteLength}) exceeds file length ${u8.byteLength}`, base + AIR_DIR_U32.OFFSET);
    }
  }

  const sorted = sections
    .map((s, i) => ({ i, start: s.offset, end: s.offset + s.byteLength, kind: s.kind }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.start < prev.end) {
      throw airError(
        AIR_ERROR_CODES.OVERLAP,
        `sections[${prev.i}] (kind ${kindName(prev.kind)}) and sections[${cur.i}] (kind ${kindName(cur.kind)}) overlap ([${prev.start},${prev.end}) vs [${cur.start},${cur.end}))`,
        AIR_HEADER_BYTES + cur.i * AIR_DIR_ENTRY_BYTES + AIR_DIR_U32.OFFSET,
      );
    }
  }
  return sections;
}

export { AirFormatError };
