import { airError, AIR_ERROR_CODES } from './errors.mjs';

export function toByteView(bytes, label = 'bytes') {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw airError(AIR_ERROR_CODES.BAD_INPUT, `${label} must be a Uint8Array, ArrayBuffer, or typed-array view`);
}

export function encodeUtf8(str) {
  if (typeof str !== 'string') {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `encodeUtf8 expects a string, got ${typeof str}`);
  }
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i);
    let cp;
    if (cu >= 0xd800 && cu <= 0xdbff) {
      if (i + 1 >= str.length) {
        throw airError(AIR_ERROR_CODES.BAD_UTF8, `lone high surrogate at string index ${i}`, i);
      }
      const lo = str.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) {
        throw airError(AIR_ERROR_CODES.BAD_UTF8, `lone high surrogate at string index ${i}`, i);
      }
      cp = 0x10000 + ((cu - 0xd800) << 10) + (lo - 0xdc00);
      i++;
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      throw airError(AIR_ERROR_CODES.BAD_UTF8, `lone low surrogate at string index ${i}`, i);
    } else {
      cp = cu;
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

export function decodeUtf8(bytes, start = 0, end = undefined) {
  const u8 = toByteView(bytes, 'utf8 bytes');
  const s = start === undefined ? 0 : start;
  const e = end === undefined ? u8.byteLength : end;
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s || e > u8.byteLength) {
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `utf8 range [${s}, ${e}) out of bounds for ${u8.byteLength} bytes`, s);
  }
  const parts = [];
  let i = s;
  while (i < e) {
    const b0 = u8[i];
    let cp;
    let len;
    if (b0 < 0x80) {
      cp = b0; len = 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f; len = 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f; len = 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07; len = 4;
    } else {
      throw airError(AIR_ERROR_CODES.BAD_UTF8, `invalid utf8 leading byte 0x${b0.toString(16)} at byte ${i}`, i);
    }
    if (i + len > e) {
      throw airError(AIR_ERROR_CODES.BAD_UTF8, `truncated utf8 sequence at byte ${i}`, i);
    }
    for (let j = 1; j < len; j++) {
      const bj = u8[i + j];
      if ((bj & 0xc0) !== 0x80) {
        throw airError(AIR_ERROR_CODES.BAD_UTF8, `invalid utf8 continuation byte 0x${bj.toString(16)} at byte ${i + j}`, i + j);
      }
      cp = (cp << 6) | (bj & 0x3f);
    }
    if (len === 3) {
      if (cp < 0x800) throw airError(AIR_ERROR_CODES.BAD_UTF8, `overlong utf8 sequence at byte ${i}`, i);
      if (cp >= 0xd800 && cp <= 0xdfff) throw airError(AIR_ERROR_CODES.BAD_UTF8, `utf8 surrogate code point at byte ${i}`, i);
    }
    if (len === 4) {
      if (cp < 0x10000) throw airError(AIR_ERROR_CODES.BAD_UTF8, `overlong utf8 sequence at byte ${i}`, i);
      if (cp > 0x10ffff) throw airError(AIR_ERROR_CODES.BAD_UTF8, `utf8 code point out of range at byte ${i}`, i);
    }
    parts.push(String.fromCodePoint(cp));
    i += len;
  }
  return parts.join('');
}

function readU32(dv, offset) {
  return dv.getUint32(offset, true);
}

export function encodeStrings(strings) {
  if (!Array.isArray(strings)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeStrings expects an array of strings');
  }
  const encoded = strings.map((s, idx) => {
    if (typeof s !== 'string') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `strings[${idx}] must be a string, got ${typeof s}`);
    }
    return encodeUtf8(s);
  });
  const count = encoded.length;
  const headerBytes = (count + 2) * 4;
  let total = headerBytes;
  for (const b of encoded) total += b.byteLength;
  if (total > 0xffffffff) {
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `strings section too large: ${total} bytes`);
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, count, true);
  let off = headerBytes;
  for (let i = 0; i < count; i++) {
    dv.setUint32(4 + i * 4, off, true);
    off += encoded[i].byteLength;
  }
  dv.setUint32(4 + count * 4, total, true);
  let cursor = headerBytes;
  for (const b of encoded) {
    out.set(b, cursor);
    cursor += b.byteLength;
  }
  return out;
}

export function decodeStrings(bytes) {
  const u8 = toByteView(bytes, 'strings bytes');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 8) {
    throw airError(AIR_ERROR_CODES.SECTION_TOO_SMALL, `strings section too small: ${u8.byteLength} < 8`, 0);
  }
  const count = readU32(dv, 0);
  const headerBytes = (count + 2) * 4;
  if (headerBytes > u8.byteLength) {
    throw airError(AIR_ERROR_CODES.TRUNCATED, `strings offset table needs ${headerBytes} bytes, section has ${u8.byteLength}`, 4);
  }
  const offsets = new Array(count + 1);
  for (let i = 0; i <= count; i++) {
    offsets[i] = readU32(dv, 4 + i * 4);
  }
  if (offsets[0] !== headerBytes) {
    throw airError(AIR_ERROR_CODES.OFFSET_ORDER, `strings offsets[0] ${offsets[0]} !== (count+2)*4 ${headerBytes}`, 4);
  }
  for (let i = 1; i <= count; i++) {
    if (offsets[i] < offsets[i - 1]) {
      throw airError(AIR_ERROR_CODES.OFFSET_ORDER, `strings offsets[${i}] ${offsets[i]} < offsets[${i - 1}] ${offsets[i - 1]}`, 4 + i * 4);
    }
    if (offsets[i] > u8.byteLength) {
      throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `strings offsets[${i}] ${offsets[i]} exceeds section length ${u8.byteLength}`, 4 + i * 4);
    }
  }
  if (offsets[count] !== u8.byteLength) {
    if (offsets[count] < u8.byteLength) {
      throw airError(AIR_ERROR_CODES.OFFSET_ORDER, `strings trailing bytes: last offset ${offsets[count]} !== section length ${u8.byteLength}`, 4 + count * 4);
    }
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `strings last offset ${offsets[count]} exceeds section length ${u8.byteLength}`, 4 + count * 4);
  }
  const result = new Array(count);
  for (let i = 0; i < count; i++) {
    result[i] = decodeUtf8(u8, offsets[i], offsets[i + 1]);
  }
  return result;
}
