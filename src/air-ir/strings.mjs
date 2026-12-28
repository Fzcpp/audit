import { airError, AIR_ERROR_CODES, isAirFormatError, toAirError, valueTrapError } from './errors.mjs';

function safeLabelText(label) {
  if (typeof label === 'string') return label;
  return 'bytes';
}

function describeType(value) {
  try {
    return typeof value;
  } catch (_) {
    return 'object';
  }
}

function safeValueText(value) {
  const t = typeof value;
  if (t === 'string') return value;
  if (t === 'number' || t === 'bigint' || t === 'boolean') return String(value);
  if (value === null) return 'null';
  if (t === 'undefined') return 'undefined';
  return t;
}

function bufferTag(bytes) {
  try {
    return Object.prototype.toString.call(bytes);
  } catch (_) {
    return '';
  }
}

function isRealBufferLike(bytes, tag) {
  if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
  try {
    new DataView(bytes);
    return true;
  } catch (_) {
    return false;
  }
}

// Realm-proof byte-source checks. `instanceof Uint8Array` resolves the
// mutable global constructor: it fails for cross-realm views (node:vm) and
// throws for proxies whose prototype trap throws a foreign error (which is
// then mistaken for a plain bad input). Instead: ArrayBuffer.isView is the
// realm-agnostic view test, and an intrinsic tag plus BYTES_PER_ELEMENT
// discriminates a genuine Uint8Array from other views and spoofs.
function stringTag(bytes) {
  try {
    return Object.prototype.toString.call(bytes);
  } catch (_) {
    return '';
  }
}

function isView(bytes) {
  try {
    return ArrayBuffer.isView(bytes);
  } catch (_) {
    return false;
  }
}

function isUint8ArrayView(bytes) {
  if (!isView(bytes)) return false;
  try {
    return stringTag(bytes) === '[object Uint8Array]' && bytes.BYTES_PER_ELEMENT === 1;
  } catch (_) {
    return false;
  }
}

function badInputError(label, value) {
  const text = safeLabelText(label);
  let detail = '';
  try {
    const t = describeType(value);
    if (t === 'string') detail = ', got string';
    else if (t === 'number' || t === 'boolean' || t === 'undefined') detail = `, got ${t} ${safeValueText(value)}`;
    else detail = `, got ${t}`;
  } catch (_) {
    detail = ', got object';
  }
  return airError(AIR_ERROR_CODES.BAD_INPUT, `${text} must be a Uint8Array, ArrayBuffer, or typed-array view${detail}`);
}

function isDetachedBuffer(buffer) {
  try {
    if (buffer === null || typeof buffer !== 'object') return true;
    const d = buffer.detached;
    if (typeof d === 'boolean') return d;
    // ArrayBuffer.prototype.detached is absent on Node 20: byteLength===0 is
    // not a detach proof (every live empty buffer qualifies), so fall back to
    // the spec probe — DataView throws TypeError only for detached buffers.
    new DataView(buffer);
    return false;
  } catch (_) {
    return true;
  }
}

function makeByteView(buffer, byteOffset, byteLength) {
  if (isDetachedBuffer(buffer)) return null;
  try {
    return new Uint8Array(buffer, byteOffset, byteLength);
  } catch (_) {
    return null;
  }
}

export function toByteView(bytes, label = 'bytes') {
  try {
    if (isUint8ArrayView(bytes)) {
      // Fast path for genuine Uint8Array (any realm): return the view
      // itself unless its buffer is detached. Reading .buffer is caught
      // below; a hostile subclass getter that throws is normalized there.
      if (isDetachedBuffer(bytes.buffer)) {
        throw badInputError(label, bytes);
      }
      return bytes;
    }
    const tag = stringTag(bytes);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
      if (!isRealBufferLike(bytes, tag)) throw badInputError(label, bytes);
      const view = makeByteView(bytes, 0, undefined);
      if (!view) throw badInputError(label, bytes);
      return view;
    }
    if (isView(bytes)) {
      // Any other typed-array view or DataView (incl. cross-realm): re-view
      // the covered byte range over the same buffer. Invalid
      // offsets/lengths from hostile accessors land in the catch below.
      let view;
      try {
        view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      } catch (_) {
        throw badInputError(label, bytes);
      }
      if (isDetachedBuffer(view.buffer)) {
        throw badInputError(label, bytes);
      }
      return view;
    }
    throw badInputError(label, bytes);
  } catch (err) {
    // A genuine AirFormatError raised by hostile accessors (e.g. a .buffer
    // getter throwing a codeless instance) passes through canonically
    // coded (errors.mjs toAirError BAD_VALUE default); anything else is a
    // plain bad input. Checked directly on the thrown value — probing the
    // input's prototype chain here could itself re-throw the foreign error.
    if (isAirFormatError(err)) throw toAirError(err);
    throw badInputError(label, bytes);
  }
}

export function encodeUtf8(str) {
  if (typeof str !== 'string') {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `encodeUtf8 expects a string, got ${describeType(str)}`);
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
  const sRaw = start === undefined ? 0 : start;
  const eRaw = end === undefined ? u8.byteLength : end;
  const sIsInt = Number.isInteger(sRaw);
  const eIsInt = Number.isInteger(eRaw);
  if (sRaw === null) {
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `utf8 start null out of bounds for ${u8.byteLength} bytes`, 0);
  }
  if (eRaw === null) {
    const sSafe = sIsInt && sRaw >= 0 ? (sRaw === 0 ? 0 : sRaw) : 0;
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `utf8 range [${sSafe}, null) out of bounds for ${u8.byteLength} bytes`, sSafe);
  }
  if (!sIsInt || sRaw < 0 || sRaw > u8.byteLength) {
    const sText = sIsInt ? String(sRaw) : safeValueText(sRaw);
    const sOff = sIsInt && sRaw >= 0 ? (sRaw === 0 ? 0 : sRaw) : 0;
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `utf8 start ${sText} out of bounds for ${u8.byteLength} bytes`, sOff);
  }
  const s = sRaw === 0 ? 0 : sRaw;
  if (!eIsInt || eRaw < s || eRaw > u8.byteLength) {
    const eText = eIsInt ? String(eRaw) : safeValueText(eRaw);
    throw airError(AIR_ERROR_CODES.OUT_OF_BOUNDS, `utf8 range [${s}, ${eText}) out of bounds for ${u8.byteLength} bytes`, s);
  }
  const e = eRaw === 0 ? 0 : eRaw;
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
  let isArr;
  try {
    isArr = Array.isArray(strings);
  } catch (_) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeStrings expects an array of strings');
  }
  if (!isArr) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeStrings expects an array of strings');
  }
  let count;
  try {
    count = strings.length;
  } catch (_) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeStrings expects an array of strings');
  }
  if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeStrings expects an array of strings');
  }
  const encoded = new Array(count);
  for (let idx = 0; idx < count; idx++) {
    let s;
    try {
      s = strings[idx];
    } catch (err) {
      let detail = 'invalid input';
      try {
        const m = err && err.message;
        if (typeof m === 'string' && m) detail = m;
      } catch {
        detail = 'invalid input';
      }
      throw valueTrapError(AIR_ERROR_CODES.BAD_INPUT, `strings[${idx}] could not be read: ${detail}`);
    }
    if (typeof s !== 'string') {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `strings[${idx}] must be a string, got ${describeType(s)}`);
    }
    encoded[idx] = encodeUtf8(s);
  }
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
