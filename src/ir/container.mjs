import {
  ByteReader,
  ByteWriter,
  asUint8Array,
  checkRange,
  encodeUtf16Units,
  readFixedAscii,
} from './bytes.mjs';

export const MAGIC = 'AIR1';
// Plain Uint8Array, like LK2_MAGIC_BYTES/LKO2_MAGIC_BYTES in sibling modules.
// A genuine typed array cannot be made read-only (index writes cannot be
// intercepted, and .buffer/.subarray expose the live store), while a Proxy
// facade would break ArrayBuffer.isView/structuredClone and buildContainer's
// view acceptance. Internal callers use the MAGIC string, so mutating this
// export cannot corrupt containers built or opened by this module.
export const MAGIC_BYTES = Uint8Array.of(0x41, 0x49, 0x52, 0x31);
export const FORMAT_VERSION = 1;
export const FIXED_HEADER_SIZE = 28;
export const DIRECTORY_ENTRY_SIZE = 20;
export const SECTION_DIRECTORY_ENTRY_SIZE = DIRECTORY_ENTRY_SIZE;

export const HEADER_OFFSETS = Object.freeze({
  magic: 0,
  formatVersion: 4,
  headerSize: 6,
  flags: 8,
  schemaHash: 12,
  engineHash: 16,
  fontProfileHash: 20,
  sectionCount: 24,
  reserved: 26,
});

export const DIRECTORY_OFFSETS = Object.freeze({
  sectionType: 0,
  flags: 2,
  elementStride: 4,
  elementCount: 8,
  byteOffset: 12,
  byteLength: 16,
});

const STRING_POOL_HEADER_SIZE = 12;
const POOL_CHUNK = 8192;

export function align4(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`align4: expected safe integer, got ${value}`);
  return Math.ceil(value / 4) * 4;
}

function assertIntArray(a, m, l) {
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i];
    if (!Number.isInteger(v) || v < 0 || v > m) throw new RangeError(`${l}[${i}]=${v}`);
  }
}

function u16(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${label}: expected u16, got ${value}`);
  }
  return value;
}

function u32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32, got ${value}`);
  }
  return value;
}

function isPlainByteSource(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function toBytesCopy(value, label) {
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return new Uint8Array(value).slice();
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError(`${label}: builder must produce a Uint8Array, ArrayBuffer, TypedArray, or byte array`);
}

function sectionPayload(entry, index) {
  const label = `buildContainer section[${index}]`;
  let out;
  let inferredStride = 0;
  let inferredCount;

  if (typeof entry.build === 'function') {
    if (Number.isInteger(entry.byteLength) && entry.byteLength >= 0) {
      const scratch = new Uint8Array(entry.byteLength);
      const result = entry.build(scratch, entry);
      out = result === undefined ? scratch : result;
    } else {
      out = entry.build(entry);
    }
  } else {
    out = entry.bytes !== undefined ? entry.bytes : entry.data !== undefined ? entry.data : entry.payload;
  }

  if (out && typeof out === 'object' && !isPlainByteSource(out) && !Array.isArray(out)) {
    const nested = out.bytes !== undefined ? out.bytes : out.data;
    if (nested !== undefined) {
      const wrapper = out;
      out = nested;
      if (wrapper.elementCount !== undefined && entry.elementCount === undefined) inferredCount = wrapper.elementCount;
      if (wrapper.elementStride !== undefined && entry.elementStride === undefined) inferredStride = wrapper.elementStride;
    }
  }

  if (out === undefined && Number.isInteger(entry.byteLength) && entry.byteLength >= 0) {
    out = new Uint8Array(entry.byteLength);
  }
  if (out === undefined) throw new TypeError(`${label}: missing bytes/data or build()`);

  const isMultiByteTypedArray = ArrayBuffer.isView(out) && !(out instanceof Uint8Array) && out.BYTES_PER_ELEMENT > 1;
  if (isMultiByteTypedArray) {
    inferredStride = inferredStride || out.BYTES_PER_ELEMENT;
    inferredCount = inferredCount !== undefined ? inferredCount : out.length;
  }
  const raw = toBytesCopy(out, label);
  return { raw, inferredStride, inferredCount };
}

export function buildContainer(sectionsOrOptions, maybeOptions = {}) {
  const options = Array.isArray(sectionsOrOptions) ? maybeOptions : (sectionsOrOptions || {});
  const list = Array.isArray(sectionsOrOptions) ? sectionsOrOptions : options.sections;
  if (!list || typeof list[Symbol.iterator] !== 'function') {
    throw new TypeError('buildContainer: expected an array of sections or { sections, ...hashes }');
  }
  const entries = Array.from(list);
  const sectionCount = entries.length;
  u16(sectionCount, 'sectionCount');

  const formatVersion = u16(options.formatVersion === undefined ? FORMAT_VERSION : options.formatVersion, 'formatVersion');
  const flags = u32(options.flags ?? 0, 'flags');
  const schemaHash = u32(options.schemaHash ?? 0, 'schemaHash');
  const engineHash = u32(options.engineHash ?? 0, 'engineHash');
  const fontProfileHash = u32(options.fontProfileHash ?? 0, 'fontProfileHash');

  const prepared = entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new TypeError(`buildContainer: section[${index}] must be an object`);
    const sectionType = u16(entry.sectionType !== undefined ? entry.sectionType : entry.type, `section[${index}].sectionType`);
    const sectionFlags = u16(entry.flags === undefined ? 0 : entry.flags, `section[${index}].flags`);
    const { raw, inferredStride, inferredCount } = sectionPayload(entry, index);
    const byteLength = raw.byteLength;

    let elementStride;
    if (entry.elementStride !== undefined) elementStride = u32(entry.elementStride, `section[${index}].elementStride`);
    else if (inferredStride > 0) elementStride = inferredStride;
    else if (entry.elementCount !== undefined && entry.elementCount > 0 && byteLength % entry.elementCount === 0) {
      elementStride = byteLength / entry.elementCount;
    } else elementStride = 0;
    u32(elementStride, `section[${index}].elementStride`);

    let elementCount;
    if (entry.elementCount !== undefined) elementCount = u32(entry.elementCount, `section[${index}].elementCount`);
    else if (inferredCount !== undefined) elementCount = u32(inferredCount, `section[${index}].elementCount`);
    else if (elementStride > 0 && byteLength % elementStride === 0) elementCount = byteLength / elementStride;
    else elementCount = byteLength;

    if (elementStride > 0 && elementCount * elementStride !== byteLength && options.allowInconsistentStrideCount !== true) {
      throw new RangeError(
        `buildContainer: section[${index}] elementCount (${elementCount}) * elementStride (${elementStride}) = ${elementCount * elementStride} does not match byteLength ${byteLength}`,
      );
    }

    return { sectionType, flags: sectionFlags, elementStride, elementCount, byteLength, raw };
  });

  const headerSize = FIXED_HEADER_SIZE + sectionCount * DIRECTORY_ENTRY_SIZE;
  u16(headerSize, 'headerSize');
  let cursor = align4(headerSize);
  for (const item of prepared) {
    cursor = align4(cursor);
    item.byteOffset = cursor;
    cursor += item.byteLength;
  }
  const totalByteLength = align4(cursor);

  const out = new Uint8Array(totalByteLength);
  const writer = new ByteWriter(out);
  writer.fixedAscii(MAGIC, 4);
  writer.u16(formatVersion).u16(headerSize).u32(flags).u32(schemaHash).u32(engineHash).u32(fontProfileHash).u16(sectionCount).u16(0);

  for (const item of prepared) {
    writer.u16(item.sectionType).u16(item.flags).u32(item.elementStride).u32(item.elementCount).u32(item.byteOffset).u32(item.byteLength);
  }
  for (const item of prepared) out.set(item.raw, item.byteOffset);
  return out.buffer;
}

export class IrContainer {
  constructor(bytes, header, sections) {
    this.bytes = bytes;
    this.buffer = bytes.buffer;
    this.byteOffset = bytes.byteOffset;
    this.byteLength = bytes.byteLength;
    this.magic = MAGIC;
    this.formatVersion = header.formatVersion;
    this.headerSize = header.headerSize;
    this.flags = header.flags;
    this.schemaHash = header.schemaHash;
    this.engineHash = header.engineHash;
    this.fontProfileHash = header.fontProfileHash;
    if (!Array.isArray(sections)) throw new TypeError('sections must be an array');
    this.sections = Object.freeze(sections.map((s, i) => {
      if (!s || typeof s !== 'object') throw new TypeError(`section[${i}] must be an object`);
      return Object.freeze({ ...s, index: s.index === undefined ? i : s.index });
    }));
    this.sectionCount = this.sections.length;
  }

  section(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.sectionCount) {
      throw new RangeError(`section index out of range: ${index} (sectionCount=${this.sectionCount})`);
    }
    return this.sections[index];
  }

  getSection(indexOrType) {
    if (Number.isInteger(indexOrType) && indexOrType >= 0 && indexOrType < this.sectionCount) {
      return this.sections[indexOrType];
    }
    return this.sectionByType(indexOrType);
  }

  sectionByType(sectionType) {
    return this.sections.find((s) => s.sectionType === sectionType);
  }

  hasSection(sectionType) {
    return this.sections.some((s) => s.sectionType === sectionType);
  }

  _view(index, Ctor, alignBytes, label) {
    const meta = this.section(index);
    checkRange(this.bytes, meta.byteOffset, meta.byteLength, label);
    const absOffset = this.byteOffset + meta.byteOffset;
    if (meta.byteOffset % alignBytes !== 0 || absOffset % Ctor.BYTES_PER_ELEMENT !== 0) {
      throw new RangeError(`${label}: byteOffset ${meta.byteOffset} is not ${Ctor.BYTES_PER_ELEMENT}-byte aligned`);
    }
    if (meta.elementStride % alignBytes !== 0) {
      throw new RangeError(`${label}: elementStride ${meta.elementStride} is not ${alignBytes}-byte aligned`);
    }
    if (meta.byteLength % Ctor.BYTES_PER_ELEMENT !== 0) {
      throw new RangeError(`${label}: byteLength ${meta.byteLength} is not a multiple of ${Ctor.BYTES_PER_ELEMENT}`);
    }
    checkRange(this.bytes, meta.byteOffset, meta.byteLength, label);
    return new Ctor(this.buffer, absOffset, meta.byteLength / Ctor.BYTES_PER_ELEMENT);
  }

  viewF32(index) {
    return this._view(index, Float32Array, 4, 'viewF32');
  }

  viewU32(index) {
    return this._view(index, Uint32Array, 4, 'viewU32');
  }

  viewI32(index) {
    return this._view(index, Int32Array, 4, 'viewI32');
  }

  viewU16(index) {
    return this._view(index, Uint16Array, 2, 'viewU16');
  }

  viewU8(index) {
    const meta = this.section(index);
    checkRange(this.bytes, meta.byteOffset, meta.byteLength, 'viewU8');
    return new Uint8Array(this.buffer, this.byteOffset + meta.byteOffset, meta.byteLength);
  }
}

export function openContainer(arrayBuffer, options = {}) {
  const bytes = asUint8Array(arrayBuffer);
  if (bytes.byteLength < FIXED_HEADER_SIZE) {
    throw new RangeError(`openContainer: file too small for header (${bytes.byteLength} < ${FIXED_HEADER_SIZE})`);
  }
  const magic = readFixedAscii(bytes, 0, 4);
  if (magic !== MAGIC) throw new Error(`openContainer: bad magic '${magic}' (expected '${MAGIC}')`);

  const r = new ByteReader(bytes, 4, FIXED_HEADER_SIZE - 4);
  const formatVersion = r.u16();
  const expectedVersion = options.expectedVersion === undefined ? FORMAT_VERSION : options.expectedVersion;
  if (formatVersion !== expectedVersion) {
    throw new Error(`openContainer: unsupported formatVersion ${formatVersion} (expected ${expectedVersion})`);
  }
  const headerSize = r.u16();
  const flags = r.u32();
  const schemaHash = r.u32();
  const engineHash = r.u32();
  const fontProfileHash = r.u32();
  const sectionCount = r.u16();
  const reserved = r.u16();
  if (reserved !== 0) throw new Error(`openContainer: reserved header field at offset 26 must be 0, got ${reserved}`);

  if (headerSize % 4 !== 0) throw new Error(`openContainer: headerSize ${headerSize} is not 4-byte aligned`);
  if (headerSize < FIXED_HEADER_SIZE) throw new Error(`openContainer: headerSize ${headerSize} smaller than fixed header`);
  if (headerSize > bytes.byteLength) throw new Error(`openContainer: headerSize ${headerSize} exceeds byteLength ${bytes.byteLength}`);
  const neededDirBytes = FIXED_HEADER_SIZE + sectionCount * DIRECTORY_ENTRY_SIZE;
  if (neededDirBytes > headerSize) {
    throw new Error(`openContainer: sectionCount ${sectionCount} directory exceeds headerSize ${headerSize}`);
  }

  const dirReader = new ByteReader(bytes, FIXED_HEADER_SIZE, headerSize - FIXED_HEADER_SIZE);
  const sections = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const sectionType = dirReader.u16();
    const sFlags = dirReader.u16();
    const elementStride = dirReader.u32();
    const elementCount = dirReader.u32();
    const byteOffset = dirReader.u32();
    const byteLength = dirReader.u32();

    if (byteOffset % 4 !== 0) throw new Error(`openContainer: section[${i}] byteOffset ${byteOffset} is not 4-byte aligned`);
    if (byteOffset < headerSize) throw new Error(`openContainer: section[${i}] byteOffset ${byteOffset} overlaps header/directory`);
    if (byteOffset > bytes.byteLength || byteLength > bytes.byteLength - byteOffset) {
      throw new Error(`openContainer: section[${i}] range [${byteOffset}, ${byteOffset + byteLength}) exceeds byteLength ${bytes.byteLength}`);
    }
    // P2-1 layering (SPEC §8.7.3): this generic guard checks the *declared*
    // product only. Sections whose own deeper layer owns an exact expected
    // stride must surface that layer's rejection instead of this generic
    // message: SEC_STRINGS (0x0002) must have stride 0 (string-pool /
    // load-template layer), and the LK2 sections 0x0011..0x0013 must match their
    // bake schemas (lk2-sections). Those shapes therefore fall through by
    // default; every other section type stays fail-closed here. Explicit
    // opt-outs (allowInconsistentStrideCount / validateStrideCount:false)
    // still open any shape for callers that own the rejection themselves.
    const deferToDeeperLayer =
      sectionType === 0x0002 ? elementStride !== 0 : sectionType >= 0x0011 && sectionType <= 0x0013;
    if (
      elementStride > 0 &&
      elementCount * elementStride !== byteLength &&
      !deferToDeeperLayer &&
      options.allowInconsistentStrideCount !== true &&
      options.validateStrideCount !== false
    ) {
      throw new Error(
        `openContainer: section[${i}] elementStride (${elementStride}) * elementCount (${elementCount}) = ${elementCount * elementStride} does not match byteLength ${byteLength} (expected elementCount * elementStride == byteLength)`,
      );
    }
    sections.push({
      index: i,
      sectionType,
      flags: sFlags,
      elementStride,
      elementCount,
      byteOffset,
      byteLength,
    });
  }

  const nonEmpty = sections.filter((s) => s.byteLength > 0).slice().sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const prev = nonEmpty[i - 1];
    const cur = nonEmpty[i];
    if (prev.byteOffset + prev.byteLength > cur.byteOffset) {
      throw new Error(`openContainer: overlapping sections at byteOffset ${cur.byteOffset} (previous section ends at ${prev.byteOffset + prev.byteLength})`);
    }
  }

  return new IrContainer(bytes, { formatVersion, headerSize, flags, schemaHash, engineHash, fontProfileHash }, sections);
}

export function buildStringPool(strings) {
  if (!strings || typeof strings[Symbol.iterator] !== 'function') {
    throw new TypeError('buildStringPool: expected an iterable of strings');
  }
  const list = Array.from(strings, (s) => {
    if (typeof s !== 'string') throw new TypeError(`buildStringPool: expected string, got ${typeof s}`);
    return s;
  });
  const encoded = list.map(encodeUtf16Units);
  let totalUnits = 0;
  for (const units of encoded) totalUnits += units.length;
  const offsets = new Uint32Array(list.length + 1);
  const units = new Uint16Array(totalUnits);
  let cursor = 0;
  for (let i = 0; i < encoded.length; i += 1) {
    offsets[i] = cursor;
    units.set(encoded[i], cursor);
    cursor += encoded[i].length;
  }
  offsets[list.length] = cursor;
  return { offsets, units };
}

export function createStringPool(offsetsOrPool, maybeUnits) {
  const offsetsInput = offsetsOrPool && offsetsOrPool.offsets !== undefined ? offsetsOrPool.offsets : offsetsOrPool;
  const unitsInput = offsetsOrPool && offsetsOrPool.units !== undefined ? offsetsOrPool.units : maybeUnits;
  if (!offsetsInput || typeof offsetsInput.length !== 'number' || !unitsInput || typeof unitsInput.length !== 'number') {
    throw new TypeError('createStringPool: expected { offsets, units } or (offsets, units)');
  }
  if (!(offsetsInput instanceof Uint32Array)) assertIntArray(offsetsInput, 0xffffffff, 'offsets');
  if (!(unitsInput instanceof Uint16Array)) assertIntArray(unitsInput, 0xffff, 'units');
  const offsets = offsetsInput instanceof Uint32Array ? offsetsInput.slice() : Uint32Array.from(offsetsInput);
  const units = unitsInput instanceof Uint16Array ? unitsInput.slice() : Uint16Array.from(unitsInput);
  if (offsets.length < 1) throw new RangeError('createStringPool: offsets must contain at least one entry');
  let prev = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    const value = offsets[i];
    if (!Number.isInteger(value) || value < prev || value > units.length) {
      throw new RangeError(`invalid offsets[${i}] = ${value}`);
    }
    prev = value;
  }
  return { offsets, units };
}

export function getString(pool, idx) {
  const offsets = pool && pool.offsets;
  const units = pool && pool.units;
  if (!offsets || !units) throw new TypeError('getString: pool must contain offsets and units');
  if (!Number.isInteger(idx) || idx < 0 || idx >= offsets.length - 1) {
    throw new RangeError(`getString: string index ${idx} out of range [0, ${Math.max(0, offsets.length - 1)})`);
  }
  const start = offsets[idx];
  const end = offsets[idx + 1];
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > units.length) {
    throw new RangeError(`getString: corrupt offsets [${start}, ${end}) for units.length=${units.length}`);
  }
  if (start === end) return '';
  const parts = [];
  for (let pos = start; pos < end; pos += POOL_CHUNK) {
    const next = Math.min(end, pos + POOL_CHUNK);
    const slice = typeof units.subarray === 'function' ? units.subarray(pos, next) : units.slice(pos, next);
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return parts.join('');
}

export function stringPoolByteLength(pool) {
  const normalized = createStringPool(pool);
  return STRING_POOL_HEADER_SIZE + normalized.offsets.length * 4 + normalized.units.length * 2;
}

export function encodeStringPool(poolOrStrings) {
  const isPoolObject = poolOrStrings && poolOrStrings.offsets !== undefined && poolOrStrings.units !== undefined;
  const pool = isPoolObject ? createStringPool(poolOrStrings) : buildStringPool(poolOrStrings);
  const offsetCount = pool.offsets.length;
  const stringCount = offsetCount - 1;
  const unitCount = pool.units.length;
  const byteLength = STRING_POOL_HEADER_SIZE + offsetCount * 4 + unitCount * 2;
  const out = new Uint8Array(byteLength);
  const writer = new ByteWriter(out);
  writer.u32(stringCount).u32(unitCount).u32(0);
  for (let i = 0; i < offsetCount; i += 1) writer.u32(pool.offsets[i]);
  for (let i = 0; i < unitCount; i += 1) writer.u16(pool.units[i]);
  return out;
}

export function decodeStringPool(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, STRING_POOL_HEADER_SIZE, 'decodeStringPool');
  const r = new ByteReader(bytes, byteOffset, STRING_POOL_HEADER_SIZE);
  const stringCount = r.u32();
  const unitCount = r.u32();
  const reserved = r.u32();
  if (reserved !== 0) throw new Error(`decodeStringPool: reserved header field must be 0, got ${reserved}`);

  const offsetCount = stringCount + 1;
  const totalByteLength = STRING_POOL_HEADER_SIZE + offsetCount * 4 + unitCount * 2;
  checkRange(bytes, byteOffset, totalByteLength, 'decodeStringPool');
  const offsetsAbs = bytes.byteOffset + byteOffset + STRING_POOL_HEADER_SIZE;
  const unitsAbs = offsetsAbs + offsetCount * 4;
  if (offsetsAbs % 4 !== 0) throw new RangeError(`decodeStringPool: offsets byte offset ${offsetsAbs} is not 4-byte aligned`);
  if (unitsAbs % 2 !== 0) throw new RangeError(`decodeStringPool: units byte offset ${unitsAbs} is not 2-byte aligned`);

  const offsets = new Uint32Array(bytes.buffer, offsetsAbs, offsetCount);
  const units = new Uint16Array(bytes.buffer, unitsAbs, unitCount);
  let prev = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    const value = offsets[i];
    if (value < prev || value > unitCount) {
      throw new Error(`decodeStringPool: corrupt offsets[${i}] = ${value} (prev=${prev}, unitCount=${unitCount})`);
    }
    prev = value;
  }
  return { offsets, units };
}

export function buildStringsSection(strings, sectionType, flags = 0) {
  u16(sectionType, 'sectionType');
  u16(flags, 'flags');
  const pool = buildStringPool(strings);
  const data = encodeStringPool(pool);
  return {
    sectionType,
    flags,
    elementStride: 0,
    elementCount: pool.offsets.length - 1,
    bytes: data,
  };
}

export function readStringPoolFromContainer(container, sectionIndex) {
  return decodeStringPool(container.viewU8(sectionIndex), 0);
}
