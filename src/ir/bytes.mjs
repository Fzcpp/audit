const UTF16_CHUNK = 8192;

export function asUint8Array(source) {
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

export function checkRange(bytes, byteOffset, size, label = 'byte access') {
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

const bufferDataViewCache = new WeakMap();

function dataViewOf(bytes) {
  const buffer = bytes.buffer;
  let dv = bufferDataViewCache.get(buffer);
  if (dv === undefined) {
    dv = new DataView(buffer);
    bufferDataViewCache.set(buffer, dv);
  }
  return dv;
}

function assertInt(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${value}`);
  }
}

function assertU32(value, label = 'u32') {
  assertInt(value, 0, 0xffffffff, label);
}

export function readU8(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 1, 'readU8');
  return bytes[byteOffset];
}

export function readU16(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 2, 'readU16');
  return dataViewOf(bytes).getUint16(bytes.byteOffset + byteOffset, true);
}

export function readU32(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 4, 'readU32');
  return dataViewOf(bytes).getUint32(bytes.byteOffset + byteOffset, true);
}

export function readI32(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 4, 'readI32');
  return dataViewOf(bytes).getInt32(bytes.byteOffset + byteOffset, true);
}

export function readF32(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 4, 'readF32');
  return dataViewOf(bytes).getFloat32(bytes.byteOffset + byteOffset, true);
}

export function readF64(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 8, 'readF64');
  return dataViewOf(bytes).getFloat64(bytes.byteOffset + byteOffset, true);
}

export function writeU8(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 1, 'writeU8');
  assertInt(value, 0, 0xff, 'writeU8');
  bytes[byteOffset] = value;
  return bytes;
}

export function writeU16(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 2, 'writeU16');
  assertInt(value, 0, 0xffff, 'writeU16');
  dataViewOf(bytes).setUint16(bytes.byteOffset + byteOffset, value, true);
  return bytes;
}

export function writeU32(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 4, 'writeU32');
  assertU32(value, 'writeU32');
  dataViewOf(bytes).setUint32(bytes.byteOffset + byteOffset, value, true);
  return bytes;
}

export function writeI32(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 4, 'writeI32');
  assertInt(value, -0x80000000, 0x7fffffff, 'writeI32');
  dataViewOf(bytes).setInt32(bytes.byteOffset + byteOffset, value, true);
  return bytes;
}

export function writeF32(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 4, 'writeF32');
  if (typeof value !== 'number') throw new TypeError(`writeF32: expected number, got ${typeof value}`);
  dataViewOf(bytes).setFloat32(bytes.byteOffset + byteOffset, value, true);
  return bytes;
}

export function writeF64(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 8, 'writeF64');
  if (typeof value !== 'number') throw new TypeError(`writeF64: expected number, got ${typeof value}`);
  dataViewOf(bytes).setFloat64(bytes.byteOffset + byteOffset, value, true);
  return bytes;
}

export function varintSize(value) {
  assertU32(value, 'varint');
  let v = value >>> 0;
  let size = 1;
  while (v >= 0x80) {
    v = v >>> 7;
    size += 1;
  }
  return size;
}

export function encodeVarint(value) {
  assertU32(value, 'encodeVarint');
  let v = value >>> 0;
  const out = new Uint8Array(varintSize(v));
  let pos = 0;
  while (v >= 0x80) {
    out[pos++] = (v & 0x7f) | 0x80;
    v = v >>> 7;
  }
  out[pos] = v;
  return out;
}

// 返回数组同时带 value/nextOffset 属性，兼容解构与字段两种取法。
function varintResult(value, nextOffset, startOffset) {
  const result = [value, nextOffset];
  result.value = value;
  result.nextOffset = nextOffset;
  result.bytesRead = nextOffset - startOffset;
  return result;
}

export function readVarint(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset >= bytes.byteLength) {
    throw new RangeError(`readVarint: offset ${byteOffset} out of bounds (byteLength=${bytes.byteLength})`);
  }
  let value = 0;
  for (let index = 0; index < 5; index += 1) {
    const pos = byteOffset + index;
    if (pos >= bytes.byteLength) {
      throw new RangeError(`readVarint: truncated varint at offset ${byteOffset}`);
    }
    const byte = bytes[pos];
    if (index === 4 && byte > 0x0f) {
      throw new Error(`readVarint: u32 varint overflow at offset ${byteOffset}`);
    }
    value += (byte & 0x7f) * (2 ** (index * 7));
    if ((byte & 0x80) === 0) return varintResult(value >>> 0, pos + 1, byteOffset);
  }
  throw new Error(`readVarint: unterminated u32 varint at offset ${byteOffset}`);
}

export function writeVarint(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  const encoded = encodeVarint(value);
  checkRange(bytes, byteOffset, encoded.byteLength, 'writeVarint');
  bytes.set(encoded, byteOffset);
  return encoded.byteLength;
}

export function encodeVarint5(value) {
  assertU32(value, 'encodeVarint5');
  const v = value >>> 0;
  return Uint8Array.of(
    (v & 0x7f) | 0x80,
    ((v >>> 7) & 0x7f) | 0x80,
    ((v >>> 14) & 0x7f) | 0x80,
    ((v >>> 21) & 0x7f) | 0x80,
    (v >>> 28) & 0x0f,
  );
}

export function writeVarint5At(target, byteOffset, value) {
  const bytes = asUint8Array(target);
  checkRange(bytes, byteOffset, 5, 'writeVarint5At');
  const encoded = encodeVarint5(value);
  bytes.set(encoded, byteOffset);
  return bytes;
}

export function writeVarint5(targetOrValue, offsetOrValue, maybeValue) {
  if (arguments.length === 1 && typeof targetOrValue === 'number') {
    return encodeVarint5(targetOrValue);
  }
  if (arguments.length >= 3) return writeVarint5At(targetOrValue, offsetOrValue, maybeValue);
  return writeVarint5At(targetOrValue, 0, offsetOrValue);
}

export function readVarint5(source, byteOffset = 0) {
  const bytes = asUint8Array(source);
  checkRange(bytes, byteOffset, 5, 'readVarint5');
  return readVarint(bytes, byteOffset).value;
}

export const decodeVarint = readVarint;
export const decodeVarint5 = readVarint5;

export function encodeUtf8(str) {
  if (typeof str !== 'string') throw new TypeError(`encodeUtf8: expected string, got ${typeof str}`);
  let byteLength = 0;
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp <= 0x7f) byteLength += 1;
    else if (cp <= 0x7ff) byteLength += 2;
    else if (cp <= 0xffff) byteLength += 3;
    else byteLength += 4;
  }

  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      cp = 0xfffd;
    }
    if (cp <= 0x7f) {
      out[pos++] = cp;
    } else if (cp <= 0x7ff) {
      out[pos++] = 0xc0 | (cp >> 6);
      out[pos++] = 0x80 | (cp & 0x3f);
    } else if (cp <= 0xffff) {
      out[pos++] = 0xe0 | (cp >> 12);
      out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      out[pos++] = 0x80 | (cp & 0x3f);
    } else {
      out[pos++] = 0xf0 | (cp >> 18);
      out[pos++] = 0x80 | ((cp >> 12) & 0x3f);
      out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
      out[pos++] = 0x80 | (cp & 0x3f);
    }
  }
  return out;
}

export function decodeUtf8(source, byteOffset = 0, byteLength) {
  const bytes = asUint8Array(source);
  const length = byteLength === undefined ? bytes.byteLength - byteOffset : byteLength;
  checkRange(bytes, byteOffset, length, 'decodeUtf8');
  const end = byteOffset + length;
  const parts = [];
  let units = [];

  const pushUnit = (unit) => {
    units.push(unit);
    if (units.length >= UTF16_CHUNK) {
      parts.push(String.fromCharCode.apply(null, units));
      units = [];
    }
  };

  let i = byteOffset;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 <= 0x7f) {
      pushUnit(b0);
      i += 1;
      continue;
    }

    let needed = 0;
    let cp = 0;
    let min2 = 0x80;
    let max2 = 0xbf;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      needed = 1;
      cp = b0 & 0x1f;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      needed = 2;
      cp = b0 & 0x0f;
      if (b0 === 0xe0) min2 = 0xa0;
      else if (b0 === 0xed) max2 = 0x9f;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      needed = 3;
      cp = b0 & 0x07;
      if (b0 === 0xf0) min2 = 0x90;
      else if (b0 === 0xf4) max2 = 0x8f;
    } else {
      pushUnit(0xfffd);
      i += 1;
      continue;
    }

    let pos = i + 1;
    let valid = true;
    for (let k = 0; k < needed; k += 1) {
      const lo = k === 0 ? min2 : 0x80;
      const hi = k === 0 ? max2 : 0xbf;
      if (pos >= end) {
        valid = false;
        break;
      }
      const b = bytes[pos];
      if (b < lo || b > hi) {
        valid = false;
        break;
      }
      cp = cp * 64 + (b & 0x3f);
      pos += 1;
    }

    if (!valid) {
      pushUnit(0xfffd);
      i = pos;
      continue;
    }

    i = pos;
    if (cp <= 0xffff) {
      pushUnit(cp);
    } else {
      const v = cp - 0x10000;
      pushUnit(0xd800 + (v >> 10));
      pushUnit(0xdc00 + (v & 0x3ff));
    }
  }

  if (units.length > 0) parts.push(String.fromCharCode.apply(null, units));
  return parts.join('');
}

export function encodeUtf16Units(str) {
  if (typeof str !== 'string') throw new TypeError(`encodeUtf16Units: expected string, got ${typeof str}`);
  const out = new Uint16Array(str.length);
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i);
  return out;
}

export function decodeUtf16Units(units, start = 0, count) {
  if (!units || typeof units.length !== 'number') {
    throw new TypeError('decodeUtf16Units: expected array-like UTF-16 code units');
  }
  const length = count === undefined ? units.length - start : count;
  assertInt(start, 0, units.length, 'decodeUtf16Units start');
  assertInt(length, 0, units.length - start, 'decodeUtf16Units count');
  const parts = [];
  const end = start + length;
  for (let pos = start; pos < end; pos += UTF16_CHUNK) {
    const next = Math.min(end, pos + UTF16_CHUNK);
    const slice = typeof units.subarray === 'function' ? units.subarray(pos, next) : units.slice(pos, next);
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return parts.join('');
}

export const encodeUtf16 = encodeUtf16Units;
export const decodeUtf16 = decodeUtf16Units;
export const stringToUtf16 = encodeUtf16Units;
export const utf16ToString = decodeUtf16Units;

export function readUtf16Units(source, byteOffset = 0, unitCount) {
  const bytes = asUint8Array(source);
  const count = unitCount === undefined ? (bytes.byteLength - byteOffset) / 2 : unitCount;
  assertInt(count, 0, 0x7fffffff, 'readUtf16Units count');
  checkRange(bytes, byteOffset, count * 2, 'readUtf16Units');
  const dv = dataViewOf(bytes);
  void dv.byteLength;
  const base = bytes.byteOffset + byteOffset;
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) out[i] = dv.getUint16(base + i * 2, true);
  return out;
}

export function writeUtf16Units(target, byteOffset, unitsOrString) {
  const bytes = asUint8Array(target);
  const units = typeof unitsOrString === 'string' ? encodeUtf16Units(unitsOrString) : unitsOrString;
  if (!units || typeof units.length !== 'number') throw new TypeError('writeUtf16Units: expected string or code unit array');
  checkRange(bytes, byteOffset, units.length * 2, 'writeUtf16Units');
  for (let i = 0; i < units.length; i += 1) {
    assertInt(units[i], 0, 0xffff, 'writeUtf16Units unit');
  }
  const dv = dataViewOf(bytes);
  void dv.byteLength;
  const base = bytes.byteOffset + byteOffset;
  for (let i = 0; i < units.length; i += 1) {
    dv.setUint16(base + i * 2, units[i], true);
  }
  return bytes;
}

export function writeFixedAscii(target, byteOffsetOrStr, strOrLength, lengthOrOffset) {
  let byteOffset;
  let str;
  let fixedLength;
  if (typeof byteOffsetOrStr === 'string') {
    str = byteOffsetOrStr;
    fixedLength = strOrLength;
    byteOffset = lengthOrOffset === undefined ? 0 : lengthOrOffset;
  } else {
    byteOffset = byteOffsetOrStr;
    str = strOrLength;
    fixedLength = lengthOrOffset;
  }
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

export function readFixedAscii(source, byteOffset = 0, fixedLength) {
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

export class ByteReader {
  constructor(source, byteOffset = 0, byteLength) {
    const bytes = asUint8Array(source);
    const length = byteLength === undefined ? bytes.byteLength - byteOffset : byteLength;
    checkRange(bytes, byteOffset, length, 'ByteReader');
    this._bytes = byteOffset === 0 && length === bytes.byteLength ? bytes : bytes.subarray(byteOffset, byteOffset + length);
    this.view = new DataView(this._bytes.buffer, this._bytes.byteOffset, this._bytes.byteLength);
    this.offset = 0;
  }

  get length() {
    return this._bytes.byteLength;
  }

  remaining() {
    return this._bytes.byteLength - this.offset;
  }

  seek(offset) {
    assertInt(offset, 0, this._bytes.byteLength, 'ByteReader.seek');
    this.offset = offset;
    return this;
  }

  skip(count) {
    assertInt(count, 0, this.remaining(), 'ByteReader.skip');
    this.offset += count;
    return this;
  }

  u8() { const v = readU8(this._bytes, this.offset); this.offset += 1; return v; }
  u16() { const v = readU16(this._bytes, this.offset); this.offset += 2; return v; }
  i32() { const v = readI32(this._bytes, this.offset); this.offset += 4; return v; }
  u32() { const v = readU32(this._bytes, this.offset); this.offset += 4; return v; }
  f32() { const v = readF32(this._bytes, this.offset); this.offset += 4; return v; }
  f64() { const v = readF64(this._bytes, this.offset); this.offset += 8; return v; }

  varint() {
    const res = readVarint(this._bytes, this.offset);
    this.offset = res.nextOffset;
    return res.value;
  }

  u32Varint() { return this.varint(); }
  varint5() { const v = readVarint5(this._bytes, this.offset); this.offset += 5; return v; }

  raw(n) {
    if (!Number.isInteger(n) || n < 0 || n > this.remaining()) {
      throw new RangeError(`ByteReader.raw: out of bounds (requested=${n}, remaining=${this.remaining()})`);
    }
    const out = this._bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  bytesView(n) { return this.raw(n); }
  bytes(n) { return this.raw(n); }
  readBytes(n) { return this.raw(n); }

  fixedAscii(n) {
    const out = readFixedAscii(this._bytes, this.offset, n);
    this.offset += n;
    return out;
  }

  utf8() {
    const start = this.offset;
    try {
      const len = this.varint();
      const slice = this.raw(len);
      return decodeUtf8(slice);
    } catch (error) {
      this.offset = start;
      throw error;
    }
  }

  string() { return this.utf8(); }

  utf16(unitCount) {
    if (!Number.isInteger(unitCount) || unitCount < 0) {
      throw new RangeError(`ByteReader.utf16: unitCount must be a non-negative integer, got ${unitCount}`);
    }
    const units = readUtf16Units(this._bytes, this.offset, unitCount);
    this.offset += unitCount * 2;
    return decodeUtf16Units(units);
  }

  readU8() { return this.u8(); }
  readU16() { return this.u16(); }
  readU32() { return this.u32(); }
  readI32() { return this.i32(); }
  readF32() { return this.f32(); }
  readF64() { return this.f64(); }
  readVarint() { return this.varint(); }
}

export class ByteWriter {
  constructor(initial = 256) {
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

  get offset() {
    return this.length;
  }

  get capacity() {
    return this.bytes.byteLength;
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

  u8(value) { assertInt(value, 0, 0xff, 'ByteWriter.u8'); this.reserve(1); this.bytes[this.length++] = value; return this; }
  u16(value) { assertInt(value, 0, 0xffff, 'ByteWriter.u16'); this.reserve(2); this.view.setUint16(this.length, value, true); this.length += 2; return this; }
  i32(value) { assertInt(value, -0x80000000, 0x7fffffff, 'ByteWriter.i32'); this.reserve(4); this.view.setInt32(this.length, value, true); this.length += 4; return this; }
  u32(value) { assertU32(value, 'ByteWriter.u32'); this.reserve(4); this.view.setUint32(this.length, value, true); this.length += 4; return this; }
  f32(value) { if (typeof value !== 'number') throw new TypeError('ByteWriter.f32: expected number'); this.reserve(4); this.view.setFloat32(this.length, value, true); this.length += 4; return this; }
  f64(value) { if (typeof value !== 'number') throw new TypeError('ByteWriter.f64: expected number'); this.reserve(8); this.view.setFloat64(this.length, value, true); this.length += 8; return this; }

  varint(value) {
    const encoded = encodeVarint(value);
    this.raw(encoded);
    return this;
  }

  varint5(value) {
    this.reserve(5);
    writeVarint5At(this.bytes, this.length, value);
    this.length += 5;
    return this;
  }

  patchVarint5(byteOffset, value) {
    assertInt(byteOffset, 0, this.length, 'ByteWriter.patchVarint5');
    if (byteOffset + 5 > this.length) throw new RangeError('ByteWriter.patchVarint5: slot extends past written length');
    writeVarint5At(this.bytes, byteOffset, value);
    return this;
  }

  raw(source) {
    const slice = source && typeof source.length === 'number' && !ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)
      ? Uint8Array.from(source)
      : asUint8Array(source);
    this.reserve(slice.byteLength);
    this.bytes.set(slice, this.length);
    this.length += slice.byteLength;
    return this;
  }

  bytesData(source) { return this.raw(source); }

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

  utf8(str) {
    const encoded = encodeUtf8(str);
    this.varint(encoded.byteLength);
    this.raw(encoded);
    return this;
  }

  utf16(str) {
    const units = encodeUtf16Units(str);
    this.reserve(units.length * 2);
    for (let i = 0; i < units.length; i += 1) {
      this.view.setUint16(this.length, units[i], true);
      this.length += 2;
    }
    return this;
  }

  toUint8Array() {
    return this.bytes.subarray(0, this.length);
  }

  toArrayBuffer() {
    return this.toUint8Array().slice().buffer;
  }

  finish() {
    return this.toUint8Array();
  }

  writeU8(v) { return this.u8(v); }
  writeU16(v) { return this.u16(v); }
  writeU32(v) { return this.u32(v); }
  writeI32(v) { return this.i32(v); }
  writeF32(v) { return this.f32(v); }
  writeF64(v) { return this.f64(v); }
  writeVarint(v) { return this.varint(v); }
}
