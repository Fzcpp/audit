// 构建期内联 AIR1 容器最小实现（tools/wx-build 专用，纯 Node，不进 wx bundle）。
// 原构建链复用已退役 IR 包的容器实现与区段常量；
// F-7 把 build-wx 与相关测试所需的最小常量/函数内联在此，
// 保持 AIR1 package.bin 的生成字节与内联前逐字节一致（28B 固定头 + 20B 目录项、
// 4 字节对齐、LE 编码、SEC_ENV_BIND=0x0001 / SEC_STRINGS=0x0002）。
// 运行时 src/ 与 wx bundle 不得引用本模块。

export const SEC_ENV_BIND = 0x0001;
export const SEC_STRINGS = 0x0002;

export const MAGIC = 'AIR1';
export const FORMAT_VERSION = 1;
export const FIXED_HEADER_SIZE = 28;
export const DIRECTORY_ENTRY_SIZE = 20;
export const STRING_POOL_HEADER_SIZE = 12;

function asUint8Array(source) {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (source instanceof ArrayBuffer || Object.prototype.toString.call(source) === '[object ArrayBuffer]') {
    return new Uint8Array(source);
  }
  if (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer) {
    return new Uint8Array(source);
  }
  throw new TypeError('Expected a Uint8Array or ArrayBuffer');
}

function checkRange(bytes, byteOffset, size, label = 'byte access') {
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`${label}: invalid byte offset ${byteOffset}`);
  }
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError(`${label}: invalid byte length ${size}`);
  }
  if (byteOffset + size > bytes.byteLength) {
    throw new RangeError(`${label}: out of bounds (offset=${byteOffset}, size=${size}, byteLength=${bytes.byteLength})`);
  }
}

function assertInt(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${value}`);
  }
}

function assertU32(value, label = 'u32') {
  assertInt(value, 0, 0xffffffff, label);
}

function readFixedAscii(source, byteOffset = 0, fixedLength) {
  const bytes = asUint8Array(source);
  if (fixedLength === undefined) throw new TypeError('readFixedAscii: fixedLength is required');
  assertInt(fixedLength, 0, 0x7fffffff, 'readFixedAscii length');
  checkRange(bytes, byteOffset, fixedLength, 'readFixedAscii');
  let out = '';
  for (let i = 0; i < fixedLength; i += 1) {
    const b = bytes[byteOffset + i];
    if (b > 0x7f) throw new RangeError(`readFixedAscii: non-ASCII byte ${b} at offset ${byteOffset + i}`);
    out += String.fromCharCode(b);
  }
  return out;
}

function writeFixedAscii(target, byteOffset, str, fixedLength) {
  if (typeof str !== 'string') throw new TypeError('writeFixedAscii: expected string value');
  assertInt(fixedLength, 0, 0x7fffffff, 'writeFixedAscii length');
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, fixedLength, 'writeFixedAscii');
  const limit = Math.min(str.length, fixedLength);
  for (let i = 0; i < limit; i += 1) {
    const code = str.charCodeAt(i);
    if (code > 0x7f) throw new RangeError(`writeFixedAscii: non-ASCII code unit ${code} at index ${i}`);
  }
  for (let i = 0; i < fixedLength; i += 1) {
    bytes[byteOffset + i] = i < str.length ? str.charCodeAt(i) : 0;
  }
  return bytes;
}

function encodeUtf16Units(str) {
  if (typeof str !== 'string') throw new TypeError(`encodeUtf16Units: expected string, got ${typeof str}`);
  const out = new Uint16Array(str.length);
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i);
  return out;
}

class ByteReader {
  constructor(source, byteOffset = 0, byteLength) {
    const bytes = asUint8Array(source);
    const length = byteLength === undefined ? bytes.byteLength - byteOffset : byteLength;
    checkRange(bytes, byteOffset, length, 'ByteReader');
    this._bytes = byteOffset === 0 && length === bytes.byteLength ? bytes : bytes.subarray(byteOffset, byteOffset + length);
    this.view = new DataView(this._bytes.buffer, this._bytes.byteOffset, this._bytes.byteLength);
    this.offset = 0;
  }

  _check(size) {
    checkRange(this._bytes, this.offset, size, 'ByteReader');
  }

  u16() {
    this._check(2);
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }

  u32() {
    this._check(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }
}

class ByteWriter {
  constructor(initial) {
    if (typeof initial === 'number') {
      if (!Number.isInteger(initial) || initial < 0) throw new RangeError(`ByteWriter: invalid capacity ${initial}`);
      this.bytes = new Uint8Array(initial);
      this.fixed = false;
    } else {
      this.bytes = asUint8Array(initial);
      this.fixed = true;
    }
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.length = 0;
  }

  reserve(extra) {
    assertInt(extra, 0, 0x7fffffff, 'ByteWriter.reserve');
    const needed = this.length + extra;
    if (needed <= this.bytes.byteLength) return;
    if (this.fixed) {
      throw new RangeError(`ByteWriter: out of bounds (need ${needed}, capacity ${this.bytes.byteLength})`);
    }
    let nextCapacity = Math.max(16, this.bytes.byteLength * 2);
    while (nextCapacity < needed) nextCapacity *= 2;
    const next = new Uint8Array(nextCapacity);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
  }

  u16(value) {
    assertInt(value, 0, 0xffff, 'ByteWriter.u16');
    this.reserve(2);
    this.view.setUint16(this.length, value, true);
    this.length += 2;
    return this;
  }

  u32(value) {
    assertU32(value, 'ByteWriter.u32');
    this.reserve(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
    return this;
  }

  fixedAscii(str, fixedLength) {
    assertInt(fixedLength, 0, 0x7fffffff, 'ByteWriter.fixedAscii length');
    if (typeof str !== 'string') throw new TypeError('ByteWriter.fixedAscii: expected string value');
    this.reserve(fixedLength);
    const startLength = this.length;
    try {
      writeFixedAscii(this.bytes, this.length, str, fixedLength);
    } catch (error) {
      this.bytes.fill(0, startLength, startLength + fixedLength);
      throw error;
    }
    this.length += fixedLength;
    return this;
  }
}

function align4(value) {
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
    const deferToDeeperLayer =
      sectionType === SEC_STRINGS ? elementStride !== 0 : sectionType >= 0x0011 && sectionType <= 0x0013;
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
