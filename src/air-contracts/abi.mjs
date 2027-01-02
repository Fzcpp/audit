/**
 * AIR1 v2 二进制容器契约（格式定版 v2，无旧格式兼容解码分支）。
 *
 * 头 16B：
 *   0..3   magic = ASCII "AIR2" ([0x41,0x49,0x52,0x32])
 *   4..5   version u16 LE = 2
 *   6..7   flags u16 LE（bit0=AIR_FLAG_REQUIRED_EXT=1 表示含必需扩展；大端标记禁用，默认 0）
 *   8..11  sectionCount u32 LE
 *   12..15 headerBytes u32 LE = 16
 *
 * 目录项 24B（紧随头部，共 sectionCount 项）：
 *   0..3 kind u32；4..7 offset u32（相对文件头绝对偏移，8B 对齐）；8..11 byteLength u32；
 *   12..15 itemCount u32；16..19 aux u32；20..23 reserved u32（必须为 0）。
 *
 * 字符串池（STRINGS）区段内部布局：
 *   u32 count，随后 (count+1) 个 u32 偏移（相对本区段数据起点），随后 UTF-8 字节区；
 *   offsets[0] = (count + 2) * 4，最后一个偏移 offsets[count] = 区段总字节数。
 */

export const AIR_MAGIC = Object.freeze([0x41, 0x49, 0x52, 0x32]);
export const AIR_FORMAT_VERSION = 2;
export const AIR_HEADER_BYTES = 16;
export const AIR_DIR_ENTRY_BYTES = 24;
export const AIR_SECTION_ALIGN = 8;
export const AIR_FLAG_REQUIRED_EXT = 1;

export const AIR_HEADER_FIELDS = Object.freeze({
  MAGIC: 0,
  VERSION: 4,
  FLAGS: 6,
  SECTION_COUNT: 8,
  HEADER_BYTES: 12,
});
export const AIR_HEADER_U16 = Object.freeze({ VERSION: 4, FLAGS: 6 });
export const AIR_HEADER_U32 = Object.freeze({ SECTION_COUNT: 8, HEADER_BYTES: 12 });
export const AIR_DIR_U32 = Object.freeze({
  KIND: 0,
  OFFSET: 4,
  BYTE_LENGTH: 8,
  ITEM_COUNT: 12,
  AUX: 16,
  RESERVED: 20,
});

export const SECTION_KIND = Object.freeze({
  STRINGS: 1,
  NODES: 2,
  ATTRS: 3,
  STYLE_RULES: 4,
  STYLE_DECLS: 5,
  MEDIA_QUERIES: 6,
  LAYOUT_INIT: 7,
  TEXT_SLOTS: 8,
  RESOURCES: 9,
  BLOB: 10,
  GLYPH_PRESET: 11,
  META: 12,
});

export const STRINGS_HEADER_U32 = 1; // 该常量仅计 count 字段占 1 个 u32，完整前缀含 (count+1) 个偏移共 (count+2) 个 u32

export const NODE_RECORD_BYTES = 40;
export const NODE_U32 = Object.freeze({
  PARENT: 0,
  FIRST_CHILD: 1,
  NEXT_SIBLING: 2,
  TAG_ID: 3,
  FLAGS: 4,
  TEXT_STR_ID: 5,
  STYLE_CLASS_ID: 6,
  ATTR_START: 7,
  ATTR_COUNT: 8,
  AUX: 9,
});
export const AIR_NIL_INDEX = 0xffffffff;

export const NODE_FLAGS = Object.freeze({
  HAS_TEXT: 1,
  IS_PSEUDO_BEFORE: 2,
  IS_PSEUDO_AFTER: 4,
  IS_ART_TEXT: 8,
  IS_IMAGE: 16,
  IS_CANVAS_3D: 32,
  IS_VIRTUAL_ONLY: 64,
});

export const ATTR_RECORD_BYTES = 8;
export const ATTR_U32 = Object.freeze({ NAME_STR_ID: 0, VALUE_STR_ID: 1 });

export const TEXT_SLOT_RECORD_BYTES = 16;
export const TEXT_SLOT_U32 = Object.freeze({ NODE_IDX: 0, SLOT_KIND: 1, STR_ID: 2, FLAGS: 3 });
export const TEXT_SLOT_KIND = Object.freeze({
  TEXT: 1,
  INNER_HTML: 2,
  VALUE: 3,
  IMG_SRC: 4,
  STYLE_TEXT: 5,
});

export const SECTION_RECORD_BYTES = Object.freeze({
  [SECTION_KIND.NODES]: NODE_RECORD_BYTES,
  [SECTION_KIND.ATTRS]: ATTR_RECORD_BYTES,
  [SECTION_KIND.TEXT_SLOTS]: TEXT_SLOT_RECORD_BYTES,
});

export class AirFormatError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'AirFormatError';
    this.code = 'AIR_FORMAT_ERROR';
  }
}

function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new AirFormatError(`${label} must be a uint32, got ${String(value)}`);
  }
}

function asUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new AirFormatError('bytes must be a Uint8Array or ArrayBuffer');
}

export function encodeAirHeader(sectionCount, flags = 0) {
  assertU32(sectionCount, 'sectionCount');
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff) {
    throw new AirFormatError(`flags must be a uint16, got ${String(flags)}`);
  }
  const out = new Uint8Array(AIR_HEADER_BYTES);
  out.set(AIR_MAGIC, AIR_HEADER_FIELDS.MAGIC);
  const dv = new DataView(out.buffer);
  dv.setUint16(AIR_HEADER_U16.VERSION, AIR_FORMAT_VERSION, true);
  dv.setUint16(AIR_HEADER_U16.FLAGS, flags, true);
  dv.setUint32(AIR_HEADER_U32.SECTION_COUNT, sectionCount, true);
  dv.setUint32(AIR_HEADER_U32.HEADER_BYTES, AIR_HEADER_BYTES, true);
  return out;
}

export function encodeDirEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new AirFormatError('dir entry must be an object');
  }
  let fields;
  try {
    fields = {
      kind: entry.kind,
      offset: entry.offset,
      byteLength: entry.byteLength,
      itemCount: entry.itemCount,
      aux: entry.aux === undefined ? 0 : entry.aux,
    };
  } catch (err) {
    throw new AirFormatError('dir entry fields must be readable', { cause: err });
  }
  const { kind, offset, byteLength, itemCount, aux } = fields;
  assertU32(kind, 'kind');
  assertU32(offset, 'offset');
  assertU32(byteLength, 'byteLength');
  assertU32(itemCount, 'itemCount');
  assertU32(aux, 'aux');
  if (offset % AIR_SECTION_ALIGN !== 0) {
    throw new AirFormatError(`section offset ${offset} is not ${AIR_SECTION_ALIGN}-byte aligned`);
  }
  const out = new Uint8Array(AIR_DIR_ENTRY_BYTES);
  const dv = new DataView(out.buffer);
  dv.setUint32(AIR_DIR_U32.KIND, kind, true);
  dv.setUint32(AIR_DIR_U32.OFFSET, offset, true);
  dv.setUint32(AIR_DIR_U32.BYTE_LENGTH, byteLength, true);
  dv.setUint32(AIR_DIR_U32.ITEM_COUNT, itemCount, true);
  dv.setUint32(AIR_DIR_U32.AUX, aux, true);
  dv.setUint32(AIR_DIR_U32.RESERVED, 0, true);
  return out;
}

export function validateSectionDirectory(sections, fileByteLength, dirEnd) {
  const errors = [];
  if (!Array.isArray(sections)) {
    return { ok: false, errors: ['sections must be an array'] };
  }
  const hasFileLen = fileByteLength !== undefined && fileByteLength !== null;
  if (hasFileLen && (!Number.isInteger(fileByteLength) || fileByteLength < 0)) {
    return { ok: false, errors: [`invalid fileByteLength: ${String(fileByteLength)}`] };
  }
  let sectionLength;
  try {
    sectionLength = sections.length;
  } catch (err) {
    throw new AirFormatError('sections length must be readable', { cause: err });
  }
  if (!Number.isInteger(sectionLength) || sectionLength < 0) {
    return { ok: false, errors: ['sections length must be a non-negative integer'] };
  }
  const derivedDirEnd = AIR_HEADER_BYTES + sectionLength * AIR_DIR_ENTRY_BYTES;
  const effectiveDirEnd = Number.isFinite(dirEnd)
    ? Math.max(AIR_HEADER_BYTES, derivedDirEnd, dirEnd)
    : derivedDirEnd;

  const knownKinds = new Set(Object.values(SECTION_KIND));
  const ranges = [];
  let stringsCount = 0;
  const seenKinds = new Set();

  for (let i = 0; i < sectionLength; i++) {
    let s;
    try {
      s = sections[i];
    } catch (err) {
      throw new AirFormatError(`sections[${i}] must be readable`, { cause: err });
    }
    if (!s || typeof s !== 'object') {
      errors.push(`sections[${i}] must be an object`);
      continue;
    }
    let kind, offset, byteLength, itemCount, aux, reserved;
    try {
      kind = s.kind;
      offset = s.offset;
      byteLength = s.byteLength;
      itemCount = s.itemCount;
      aux = s.aux ?? 0;
      reserved = s.reserved;
    } catch (err) {
      throw new AirFormatError(`sections[${i}] fields must be readable`, { cause: err });
    }
    for (const [key, val] of [['kind', kind], ['offset', offset], ['byteLength', byteLength], ['itemCount', itemCount], ['aux', aux]]) {
      if (!Number.isInteger(val) || val < 0 || val > 0xffffffff) {
        errors.push(`sections[${i}].${key} must be uint32, got ${String(val)}`);
      }
    }
    if (reserved !== undefined && reserved !== 0) {
      errors.push(`sections[${i}].reserved must be 0`);
    }
    if (Number.isInteger(kind) && !knownKinds.has(kind)) {
      errors.push(`sections[${i}].kind ${kind} is not a known AIR1 v2 SECTION_KIND`);
    }
    if (Number.isInteger(kind)) {
      if (seenKinds.has(kind)) {
        errors.push(`sections[${i}].kind ${kind} duplicates an earlier section kind`);
      } else {
        seenKinds.add(kind);
      }
    }
    if (!Number.isInteger(offset) || !Number.isInteger(byteLength)) continue;

    if (offset < effectiveDirEnd) {
      errors.push(`sections[${i}].offset ${offset} overlaps header/directory [0, ${effectiveDirEnd})`);
    }
    if (offset % AIR_SECTION_ALIGN !== 0) {
      errors.push(`sections[${i}].offset ${offset} not aligned to ${AIR_SECTION_ALIGN}`);
    }
    if (offset + byteLength > 0xffffffff) {
      errors.push(`sections[${i}] offset+byteLength overflow`);
    } else if (hasFileLen && offset + byteLength > fileByteLength) {
      errors.push(`sections[${i}] range [${offset}, ${offset + byteLength}) exceeds fileByteLength ${fileByteLength}`);
    }
    if (kind === SECTION_KIND.STRINGS) {
      stringsCount++;
      if (byteLength < (STRINGS_HEADER_U32 + 1) * 4) {
        errors.push(`STRINGS section byteLength ${byteLength} too small for count + (count+1) offsets`);
      }
    }
    const stride = SECTION_RECORD_BYTES[kind];
    if (stride && Number.isInteger(itemCount) && byteLength < itemCount * stride) {
      errors.push(`sections[${i}] byteLength ${byteLength} < itemCount ${itemCount} * stride ${stride}`);
    }
    ranges.push({ i, start: offset, end: offset + byteLength, byteLength });
  }

  if (stringsCount > 1) {
    errors.push(`at most one STRINGS section allowed, got ${stringsCount}`);
  }

  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  let maxEnd = -1;
  let maxEndIdx = -1;
  let maxEndStart = 0;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.start < maxEnd) {
      errors.push(`sections[${maxEndIdx}] and sections[${cur.i}] overlap ([${maxEndStart},${maxEnd}) vs [${cur.start},${cur.end}))`);
    }
    if (cur.end > maxEnd) {
      maxEnd = cur.end;
      maxEndIdx = cur.i;
      maxEndStart = cur.start;
    }
  }

  return { ok: errors.length === 0, errors };
}

export function decodeAirDirectory(bytes) {
  const u8 = asUint8Array(bytes);
  if (u8.byteLength < AIR_HEADER_BYTES) {
    throw new AirFormatError(`truncated AIR2 header: ${u8.byteLength} < ${AIR_HEADER_BYTES}`);
  }
  for (let i = 0; i < AIR_MAGIC.length; i++) {
    if (u8[AIR_HEADER_FIELDS.MAGIC + i] !== AIR_MAGIC[i]) {
      throw new AirFormatError('bad AIR2 magic (expected ASCII "AIR2")');
    }
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint16(AIR_HEADER_U16.VERSION, true);
  const flags = dv.getUint16(AIR_HEADER_U16.FLAGS, true);
  const sectionCount = dv.getUint32(AIR_HEADER_U32.SECTION_COUNT, true);
  const headerBytes = dv.getUint32(AIR_HEADER_U32.HEADER_BYTES, true);

  if (version !== AIR_FORMAT_VERSION) {
    throw new AirFormatError(`unsupported AIR format version ${version} (expected ${AIR_FORMAT_VERSION})`);
  }
  if (headerBytes !== AIR_HEADER_BYTES) {
    throw new AirFormatError(`headerBytes ${headerBytes} !== ${AIR_HEADER_BYTES}`);
  }
  const dirEnd = AIR_HEADER_BYTES + sectionCount * AIR_DIR_ENTRY_BYTES;
  if (dirEnd > u8.byteLength) {
    throw new AirFormatError(`truncated directory: need ${dirEnd} bytes, have ${u8.byteLength}`);
  }

  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const base = AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES;
    const kind = dv.getUint32(base + AIR_DIR_U32.KIND, true);
    const offset = dv.getUint32(base + AIR_DIR_U32.OFFSET, true);
    const byteLength = dv.getUint32(base + AIR_DIR_U32.BYTE_LENGTH, true);
    const itemCount = dv.getUint32(base + AIR_DIR_U32.ITEM_COUNT, true);
    const aux = dv.getUint32(base + AIR_DIR_U32.AUX, true);
    const reserved = dv.getUint32(base + AIR_DIR_U32.RESERVED, true);
    if (reserved !== 0) {
      throw new AirFormatError(`dir entry ${i} reserved field must be 0, got ${reserved}`);
    }
    sections.push({ kind, offset, byteLength, itemCount, aux });
  }

  const check = validateSectionDirectory(sections, u8.byteLength, dirEnd);
  if (!check.ok) {
    throw new AirFormatError(`invalid section directory: ${check.errors.join('; ')}`);
  }
  for (const s of sections) {
    if (s.offset < dirEnd) {
      throw new AirFormatError(`section kind ${s.kind} offset ${s.offset} overlaps header/directory [0, ${dirEnd})`);
    }
  }

  return { version, flags, sectionCount, sections };
}
