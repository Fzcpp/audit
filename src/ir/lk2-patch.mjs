import {
  ByteReader,
  asUint8Array,
  checkRange,
  decodeUtf8,
  encodeUtf8,
  readVarint5,
  writeVarint5At,
} from './bytes.mjs';

export const LK2_MAGIC = 'LK2\0';
export const LK2_MAGIC_BYTES = Uint8Array.of(0x4c, 0x4b, 0x32, 0x00);
export const LK2_VERSION = 2;
export const LK2_HEADER_FIXED_SIZE = 24;
export const ROOT_SENTINEL = 0xffffffff;
export const VARINT_SLOT_BYTES = 5;

export const LK2_KIND_FULL = 0;
export const LK2_KIND_DELTA = 1;
export const FLAG_WARM_TEMPLATE = 0x01;
export const FLAG_DISABLE_TEMPLATE = 0x02;
export const FLAG_TYPED_STYLE = 0x04;
export const LK2_ALLOWED_FLAGS = FLAG_WARM_TEMPLATE | FLAG_DISABLE_TEMPLATE | FLAG_TYPED_STYLE;

export const LK2_HEADER_OFFSETS = Object.freeze({
  magic: 0,
  version: 4,
  kind: 6,
  flags: 7,
  frameId: 8,
  viewport: 12,
  viewportWidth: 12,
  viewportHeight: 16,
  viewportDpr: 20,
  treeKey: 24,
});

export const HEADER_OFFSETS = LK2_HEADER_OFFSETS;
export const LK2_OFFSETS = LK2_HEADER_OFFSETS;

export const LK2_OPCODES = Object.freeze({
  SET_VIEWPORT: 0x01,
  INSERT_NODE: 0x02,
  REMOVE_SUBTREE: 0x03,
  MOVE_NODE: 0x04,
  SET_STYLE: 0x05,
  SET_TEXT: 0x06,
  SET_CHILDREN_ORDER: 0x07,
  INVALIDATE: 0x08,
  UPSERT_STYLE: 0x09,
  UPSERT_TEXT: 0x0a,
  RESET: 0x0b,
});

export const STYLE_TYPED_MARKER = 0xff;
export const STYLE_SCHEMA_REV = 2;

// 与 layout-kernel/src/layout/compiled_style.rs 的 style_fields! 枚举顺序及 JS STYLE_FIELD_KEYS 一致。
export const STYLE_FIELD_KEYS = Object.freeze(["display","position","boxSizing","width","height","minWidth","minHeight","maxWidth","maxHeight","marginTop","marginRight","marginBottom","marginLeft","paddingTop","paddingRight","paddingBottom","paddingLeft","borderTopWidth","borderRightWidth","borderBottomWidth","borderLeftWidth","top","right","bottom","left","float","clear","overflow","overflowX","flexDirection","flexWrap","flexGrow","flexShrink","flexBasis","justifyContent","justifyItems","alignItems","alignSelf","alignContent","justifySelf","order","rowGap","columnGap","gap","columnCount","columnWidth","columnFill","columns","gridTemplateColumns","gridTemplateRows","gridTemplateAreas","gridAutoFlow","gridAutoColumns","gridAutoRows","gridColumnStart","gridColumnEnd","gridRowStart","gridRowEnd","gridArea","gridColumn","gridRow","tableLayout","borderCollapse","borderSpacing","captionSide","containerType","containerName","aspectRatio","webkitLineClamp","fontSize","lineHeight","letterSpacing","wordSpacing","textTransform","textAlign","textIndent","whiteSpace","direction","fontFamily","fontWeight","fontStyle","fontStretch","fontVariantNumeric","fontFeatureSettings","fontKerning","verticalAlign","chWidth","opacity","visibility","zIndex"]);

export const STYLE_FIELD_COUNT = STYLE_FIELD_KEYS.length;
const STYLE_FIELD_INDEX = new Map(STYLE_FIELD_KEYS.map((key, index) => [key, index]));

function describeValue(value) {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0';
    return String(value);
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return typeof value;
}

function isArrayLikeOffsetObject(obj) {
  // Arrays and other index-bearing objects ([5], {0: 0}, typed arrays) are
  // not offset descriptors: their byteOffset would come from an index,
  // not a field.
  try {
    return Array.isArray(obj) || Object.prototype.hasOwnProperty.call(obj, '0');
  } catch {
    return false;
  }
}

function readOwnOnce(obj, key, label) {
  // Single read of an own property; inherited members (Object.prototype,
  // Array.prototype indices, Date methods, ...) never satisfy a contract
  // field, and a throwing getter surfaces as a RangeError naming the field.
  if (isArrayLikeOffsetObject(obj)) {
    throw new RangeError(`${label}: invalid byte offset ${describeValue(obj)} (expected options object with byteOffset field)`);
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    return obj[key];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RangeError(`${label}: invalid option field ${key}: getter threw (${reason})`);
  }
}

function normalizeOffsetAndOptions(byteOffsetOrOptions, optionsOrLength, label) {
  if (byteOffsetOrOptions && typeof byteOffsetOrOptions === 'object') {
    const opts = byteOffsetOrOptions;
    return {
      byteOffsetLabel: label,
      byteOffset: readOwnOnce(opts, 'byteOffset', label),
      byteLength: readOwnOnce(opts, 'byteLength', label),
      options: opts,
    };
  }
  if (typeof optionsOrLength === 'number' || typeof optionsOrLength === 'bigint') {
    return { byteOffsetLabel: label, byteOffset: byteOffsetOrOptions, byteLength: optionsOrLength, options: {} };
  }
  const options = optionsOrLength || {};
  return { byteOffsetLabel: label, byteOffset: byteOffsetOrOptions, byteLength: readOwnOnce(options, 'byteLength'), options };
}

function resolveByteOffset(norm, label) {
  const byteOffset = norm.byteOffset;
  if (byteOffset === undefined) return 0;
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`${label}: invalid byte offset ${describeValue(byteOffset)}`);
  }
  return byteOffset === 0 ? 0 : byteOffset;
}

function resolveByteLength(rawByteLength, sourceLength, start, label) {
  if (rawByteLength === undefined) return sourceLength - start;
  if (!Number.isSafeInteger(rawByteLength) || rawByteLength < 0) {
    throw new RangeError(`${label}: invalid byte length ${describeValue(rawByteLength)}`);
  }
  return rawByteLength === 0 ? 0 : rawByteLength;
}

function readOptionField(options, key, label, describe) {
  // Single read of an own option field. Undefined means absent; anything
  // else must pass the field's own contract check before any use.
  let raw;
  try {
    if (!Object.prototype.hasOwnProperty.call(options, key)) return undefined;
    raw = options[key];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RangeError(`${label}: invalid option ${key}: getter threw (${reason})`);
  }
  if (raw === undefined) return undefined;
  const result = describe(raw);
  if (!result.ok) {
    throw new RangeError(`${label}: invalid option ${key} ${describeValue(raw)} (${result.reason})`);
  }
  return result.value;
}

function readStrictUtf8(reader, label) {
  const byteLength = reader.varint();
  const slice = reader.raw(byteLength);
  const text = decodeUtf8(slice);
  const roundTrip = encodeUtf8(text);
  if (roundTrip.byteLength !== slice.byteLength) throw new Error(`${label}: invalid UTF-8 string`);
  for (let i = 0; i < slice.byteLength; i += 1) {
    if (roundTrip[i] !== slice[i]) throw new Error(`${label}: invalid UTF-8 string`);
  }
  return text;
}

function readStrictBool(reader, label) {
  const byte = reader.u8();
  if (byte !== 0 && byte !== 1) throw new Error(`${label}: invalid bool byte ${byte}`);
  return byte === 1;
}

function readTaggedValue(reader) {
  const tag = reader.u8();
  switch (tag) {
    case 0:
      return { tag, value: null };
    case 1:
      return { tag, value: readStrictUtf8(reader, 'TaggedValue.str') };
    case 2: {
      const value = reader.f64();
      if (!Number.isFinite(value)) throw new Error(`TaggedValue.num: non-finite f64 ${value}`);
      return { tag, value };
    }
    case 3:
      return { tag, value: readStrictBool(reader, 'TaggedValue.bool') };
    default:
      throw new Error(`TaggedValue: unknown tag ${tag}`);
  }
}

export function validateLk2Header(source, byteOffset = 0, options = {}) {
  const label = 'validateLk2Header';
  const norm = normalizeOffsetAndOptions(byteOffset, options, label);
  const start = resolveByteOffset(norm, label);
  const allBytes = asUint8Array(source);
  const length = resolveByteLength(norm.byteLength, allBytes.byteLength, start, label);
  if (length < LK2_HEADER_FIXED_SIZE) {
    throw new RangeError(`validateLk2Header: out of bounds, buffer shorter than 24-byte header (length=${length})`);
  }
  checkRange(allBytes, start, length, label);
  const requireFiniteViewport = readOptionField(norm.options, 'requireFiniteViewport', label, (raw) => (
    typeof raw === 'boolean'
      ? { ok: true, value: raw }
      : { ok: false, reason: 'expected boolean' }
  ));
  const frame = allBytes.subarray(start, start + length);
  const reader = new ByteReader(frame);

  const magicBytes = reader.raw(4);
  for (let i = 0; i < 4; i += 1) {
    if (magicBytes[i] !== LK2_MAGIC_BYTES[i]) throw new Error(`validateLk2Header: bad magic (expected "LK2\\0")`);
  }
  const version = reader.u16();
  if (version !== LK2_VERSION) throw new Error(`validateLk2Header: unsupported version ${version} (expected ${LK2_VERSION})`);
  const kind = reader.u8();
  if (kind !== LK2_KIND_FULL && kind !== LK2_KIND_DELTA) throw new Error(`validateLk2Header: invalid kind ${kind}`);
  const flags = reader.u8();
  if ((flags & ~LK2_ALLOWED_FLAGS) !== 0) throw new Error(`validateLk2Header: unknown flag bits 0x${flags.toString(16)}`);

  const frameId = reader.u32();
  const width = reader.f32();
  const height = reader.f32();
  const dpr = reader.f32();
  if (requireFiniteViewport && (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(dpr))) {
    throw new Error('validateLk2Header: viewport values must be finite');
  }
  const treeKey = readStrictUtf8(reader, 'tree_key');
  const headerByteLength = reader.offset;

  return {
    valid: true,
    magic: LK2_MAGIC,
    version,
    kind,
    flags,
    typedStyle: (flags & FLAG_TYPED_STYLE) !== 0,
    warm: (flags & FLAG_WARM_TEMPLATE) !== 0,
    disableTemplate: (flags & FLAG_DISABLE_TEMPLATE) !== 0,
    frameId,
    viewport: { width, height, dpr, w: width, h: height },
    width,
    height,
    dpr,
    treeKey,
    headerByteLength,
    bodyOffset: start + headerByteLength,
    bodyStart: start + headerByteLength,
  };
}

export function isValidLk2Header(source, byteOffset = 0, options = {}) {
  try {
    validateLk2Header(source, byteOffset, options);
    return true;
  } catch {
    return false;
  }
}

export function validateTypedStyleRecord(source, byteOffset = 0, options = {}) {
  const label = 'validateTypedStyleRecord';
  const norm = normalizeOffsetAndOptions(byteOffset, options, label);
  const start = resolveByteOffset(norm, label);
  const expectedFontMetricsId = readOptionField(norm.options, 'expectedFontMetricsId', label, (raw) => (
    Number.isSafeInteger(raw) && raw >= 0 && raw <= 0xffffffff
      ? { ok: true, value: raw === 0 ? 0 : raw }
      : { ok: false, reason: 'expected u32 integer' }
  ));
  const allBytes = asUint8Array(source);
  const length = resolveByteLength(norm.byteLength, allBytes.byteLength, start, label);
  checkRange(allBytes, start, length, label);
  const slice = allBytes.subarray(start, start + length);
  const reader = new ByteReader(slice);

  const marker = reader.u8();
  if (marker !== STYLE_TYPED_MARKER) throw new Error(`validateTypedStyleRecord: bad marker 0x${marker.toString(16)} (expected 0xFF)`);
  const schemaRev = reader.u8();
  if (schemaRev !== STYLE_SCHEMA_REV) throw new Error(`validateTypedStyleRecord: unsupported schema_rev ${schemaRev} (expected ${STYLE_SCHEMA_REV})`);
  const fontMetricsId = reader.u32();

  const fieldCount = reader.varint();
  if (fieldCount > reader.remaining()) throw new Error(`validateTypedStyleRecord: field_count ${fieldCount} exceeds remaining bytes`);
  if (fieldCount > STYLE_FIELD_COUNT) throw new Error(`validateTypedStyleRecord: field_count ${fieldCount} exceeds STYLE_FIELD_COUNT ${STYLE_FIELD_COUNT}`);

  const fields = [];
  let lastIndex = -1;
  for (let i = 0; i < fieldCount; i += 1) {
    const index = reader.varint();
    if (index >= STYLE_FIELD_COUNT) throw new Error(`validateTypedStyleRecord: field index ${index} >= ${STYLE_FIELD_COUNT}`);
    if (index <= lastIndex) throw new Error(`validateTypedStyleRecord: field index ${index} not strictly ascending after ${lastIndex}`);
    lastIndex = index;
    const { tag, value } = readTaggedValue(reader);
    fields.push({ index, key: STYLE_FIELD_KEYS[index], tag, value });
  }

  const extraCount = reader.varint();
  if (extraCount > reader.remaining()) throw new Error(`validateTypedStyleRecord: extra_count ${extraCount} exceeds remaining bytes`);
  const extras = [];
  const seenExtra = new Set();
  for (let i = 0; i < extraCount; i += 1) {
    const key = readStrictUtf8(reader, 'extra key');
    if (STYLE_FIELD_INDEX.has(key)) throw new Error(`validateTypedStyleRecord: extra key '${key}' is a known typed field`);
    if (seenExtra.has(key)) throw new Error(`validateTypedStyleRecord: duplicate extra key '${key}'`);
    seenExtra.add(key);
    const { tag, value } = readTaggedValue(reader);
    extras.push({ key, tag, value });
  }

  const isEmpty = fieldCount === 0 && extraCount === 0;
  if (!isEmpty && fontMetricsId === 0) {
    throw new Error('validateTypedStyleRecord: non-empty style has font_metrics_id 0');
  }
  if (expectedFontMetricsId !== undefined && fontMetricsId !== expectedFontMetricsId) {
    throw new Error(`validateTypedStyleRecord: font_metrics_id ${fontMetricsId} != expected ${expectedFontMetricsId}`);
  }

  return {
    valid: true,
    marker,
    schemaRev,
    fontMetricsId,
    fieldCount,
    fields,
    extraCount,
    extras,
    isEmpty,
    byteLength: reader.offset,
    nextOffset: start + reader.offset,
    endOffset: start + reader.offset,
  };
}

export function isValidTypedStyleRecord(source, byteOffset = 0, options = {}) {
  try {
    validateTypedStyleRecord(source, byteOffset, options);
    return true;
  } catch {
    return false;
  }
}

function entryField(entry, keys, label) {
  // First alias whose value is not undefined, read exactly once. A throwing
  // getter fails the whole patch before any byte is written.
  for (const key of keys) {
    let raw;
    try {
      const has = Object.prototype.hasOwnProperty.call(entry, key);
      raw = has ? entry[key] : undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new RangeError(`patchNodeIds: ${label} field ${key}: getter threw (${reason})`);
    }
    if (raw !== undefined) return raw;
  }
  return undefined;
}

function entryHasField(entry, key) {
  try {
    return Object.prototype.hasOwnProperty.call(entry, key);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RangeError(`patchNodeIds: field ${key}: getter threw (${reason})`);
  }
}

const NODE_ID_OFFSET_KEYS = ['nodeIdOffset', 'nodeIdByteOffset', 'idOffset', 'nodeOffset', 'nodeIdSlot', 'nodeSlot', 'slotOffset'];
const PARENT_ID_OFFSET_KEYS = ['parentIdOffset', 'parentIdByteOffset', 'parentOffset', 'parentByteOffset', 'parentIdSlot', 'parentSlot'];
const LOCAL_INDEX_KEYS = ['localIndex', 'localId', 'localNodeIndex'];
const LOCAL_PARENT_KEYS = ['localParentIndex', 'localParent', 'parentLocalIndex'];

export function patchNodeIds(templateBytes, nodeBaseId, slots) {
  const bytes = asUint8Array(templateBytes);
  if (!Number.isSafeInteger(nodeBaseId) || nodeBaseId < 1 || nodeBaseId >= ROOT_SENTINEL) {
    throw new RangeError(`patchNodeIds: nodeBaseId must be an integer in [1, ${ROOT_SENTINEL - 1}], got ${describeValue(nodeBaseId)}`);
  }
  let list;
  if (typeof slots === 'string' || slots === null || slots === undefined) {
    throw new TypeError('patchNodeIds: slots must be an array/iterable or offset descriptor map');
  }
  let slotsIterator;
  try {
    slotsIterator = typeof slots === 'object' || typeof slots === 'function' ? slots[Symbol.iterator] : undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RangeError(`patchNodeIds: slots[Symbol.iterator]: getter threw (${reason})`);
  }
  if (typeof slotsIterator === 'function') list = Array.from(slots);
  else if (slots && typeof slots === 'object') {
    try {
      list = Object.values(slots);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new RangeError(`patchNodeIds: slots descriptor map: getter threw (${reason})`);
    }
  } else throw new TypeError('patchNodeIds: slots must be an array/iterable or offset descriptor map');
  const planned = [];
  const intervals = [];
  let prevLocalIndex = -1;

  const checkSlotOffset = (offset, label) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + VARINT_SLOT_BYTES > bytes.byteLength) {
      throw new RangeError(`patchNodeIds: ${label} ${describeValue(offset)} out of bounds for 5-byte slot (byteLength=${bytes.byteLength})`);
    }
    const normalized = offset === 0 ? 0 : offset;
    intervals.push([normalized, normalized + VARINT_SLOT_BYTES]);
    return normalized;
  };

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const isNumberEntry = typeof entry === 'number';
    if (!isNumberEntry && (!entry || typeof entry !== 'object')) {
      throw new TypeError(`patchNodeIds: slots[${i}] must be an offset number or slot descriptor object`);
    }

    const localIndexRaw = isNumberEntry
      ? i
      : entryField(entry, LOCAL_INDEX_KEYS, `slots[${i}]`);
    const localIndex = localIndexRaw === undefined ? i : localIndexRaw;
    if (!Number.isSafeInteger(localIndex) || localIndex < 0) {
      throw new RangeError(`patchNodeIds: slots[${i}] localIndex must be a non-negative integer, got ${describeValue(localIndex)}`);
    }
    if (i > 0 && localIndex <= prevLocalIndex) {
      throw new Error(`patchNodeIds: Insert ids must be strictly increasing (localIndex ${localIndex} after ${prevLocalIndex} at slots[${i}])`);
    }
    prevLocalIndex = localIndex;

    const id = nodeBaseId + localIndex;
    if (!Number.isSafeInteger(id) || id < 1 || id >= ROOT_SENTINEL) {
      throw new Error(`patchNodeIds: computed node id ${id} is invalid or hits sentinel 0xFFFFFFFF`);
    }

    const nodeIdRaw = isNumberEntry
      ? entry
      : entryField(entry, NODE_ID_OFFSET_KEYS, `slots[${i}]`);
    if (nodeIdRaw === undefined) throw new Error(`patchNodeIds: slots[${i}] missing nodeIdOffset`);
    const nodeIdOffset = checkSlotOffset(nodeIdRaw, `slots[${i}].nodeIdOffset`);
    planned.push({ offset: nodeIdOffset, value: id, kind: 'nodeId', localIndex });

    let localParentRaw;
    let hasLocalParentKey = false;
    if (!isNumberEntry) {
      for (const key of LOCAL_PARENT_KEYS) {
        if (entryHasField(entry, key)) {
          localParentRaw = entryField(entry, [key], `slots[${i}]`);
          hasLocalParentKey = true;
          break;
        }
      }
    }
    const parentIdOffsetRaw = isNumberEntry
      ? undefined
      : entryField(entry, PARENT_ID_OFFSET_KEYS, `slots[${i}]`);
    let explicitRoot = false;
    if (!isNumberEntry) {
      if (entryField(entry, ['isRoot'], `slots[${i}]`) === true) explicitRoot = true;
      else if (entryField(entry, ['root'], `slots[${i}]`) === true) explicitRoot = true;
      else if (localParentRaw === null || localParentRaw === -1) explicitRoot = true;
    }

    if (explicitRoot) {
      if (parentIdOffsetRaw !== undefined && parentIdOffsetRaw !== null) {
        const parentIdOffset = checkSlotOffset(parentIdOffsetRaw, `slots[${i}].parentIdOffset`);
        planned.push({ offset: parentIdOffset, value: ROOT_SENTINEL, kind: 'rootParent', localIndex });
      }
      continue;
    }

    if (!hasLocalParentKey || localParentRaw === undefined) {
      if (parentIdOffsetRaw !== undefined && parentIdOffsetRaw !== null) {
        throw new Error(`patchNodeIds: slots[${i}] has parentIdOffset but unresolved localParentIndex (pass null explicitly for root)`);
      }
      continue;
    }

    if (localParentRaw === ROOT_SENTINEL) {
      throw new Error(`patchNodeIds: slots[${i}] localParentIndex must not be unfilled sentinel 0xFFFFFFFF (use null for root)`);
    }
    if (!Number.isSafeInteger(localParentRaw) || localParentRaw < 0) {
      throw new RangeError(`patchNodeIds: slots[${i}] localParentIndex must be a non-negative integer or null for root, got ${describeValue(localParentRaw)}`);
    }
    if (localParentRaw >= localIndex) {
      throw new Error(`patchNodeIds: parent must appear before child at slots[${i}] (localParentIndex ${localParentRaw} >= localIndex ${localIndex})`);
    }
    const parentId = nodeBaseId + localParentRaw;
    if (!Number.isSafeInteger(parentId) || parentId < 1 || parentId >= ROOT_SENTINEL) {
      throw new Error(`patchNodeIds: computed parent id ${parentId} is invalid or hits sentinel 0xFFFFFFFF`);
    }

    if (parentIdOffsetRaw !== undefined && parentIdOffsetRaw !== null) {
      const parentIdOffset = checkSlotOffset(parentIdOffsetRaw, `slots[${i}].parentIdOffset`);
      planned.push({ offset: parentIdOffset, value: parentId, kind: 'parentId', localIndex });
    }
  }

  const sortedIntervals = intervals.slice().sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  for (let i = 1; i < sortedIntervals.length; i += 1) {
    const prev = sortedIntervals[i - 1];
    const cur = sortedIntervals[i];
    if (cur[0] < prev[1]) {
      throw new Error(`patchNodeIds: overlapping 5-byte slots [${prev[0]}, ${prev[1]}) and [${cur[0]}, ${cur[1]})`);
    }
  }

  for (const item of planned) {
    writeVarint5At(bytes, item.offset, item.value);
  }
  for (const item of planned) {
    const actual = readVarint5(bytes, item.offset);
    if (actual !== item.value || (item.kind !== 'rootParent' && (actual === ROOT_SENTINEL || (item.kind === 'nodeId' && actual === 0)))) {
      throw new Error(`patchNodeIds: readback verification failed at byte offset ${item.offset}`);
    }
  }
  return bytes;
}

export function patchFrameAndViewport(templateBytes, frameId, w, h, dpr) {
  const bytes = asUint8Array(templateBytes);
  checkRange(bytes, 0, LK2_HEADER_FIXED_SIZE, 'patchFrameAndViewport');
  if (!Number.isSafeInteger(frameId) || frameId < 0 || frameId > 0xffffffff) {
    throw new RangeError(`patchFrameAndViewport: frameId must be u32, got ${describeValue(frameId)}`);
  }
  const viewportValues = [['w', w], ['h', h], ['dpr', dpr]];
  for (const [name, value] of viewportValues) {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
      throw new RangeError(`patchFrameAndViewport: viewport ${name} must be a finite f32 value, got ${describeValue(value)}`);
    }
  }
  const normalizedFrameId = frameId === 0 ? 0 : frameId;

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setUint32(LK2_HEADER_OFFSETS.frameId, normalizedFrameId, true);
  dv.setFloat32(LK2_HEADER_OFFSETS.viewportWidth, w, true);
  dv.setFloat32(LK2_HEADER_OFFSETS.viewportHeight, h, true);
  dv.setFloat32(LK2_HEADER_OFFSETS.viewportDpr, dpr, true);
  return bytes;
}
