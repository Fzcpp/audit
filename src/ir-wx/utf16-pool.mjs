const POOL_HEADER_SIZE = 12;
const DEFAULT_CACHE_SIZE = 64;
const CHUNK_SIZE = 8192;

export class WxPoolViewError extends Error {
  constructor(message, info = {}) {
    super(message);
    const meta = info === null || info === undefined ? {} : info;
    this.name = 'WxPoolViewError';
    this.code = meta.code || 'WX_POOL_VIEW_ERROR';
    if (meta.index !== undefined) this.index = meta.index;
  }
}

function isArrayBufferLike(value) {
  if (value instanceof ArrayBuffer) return true;
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return true;
  return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

function isSharedBuffer(buffer) {
  return typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer;
}

function probeBufferUsable(buffer) {
  try {
    new Uint8Array(buffer, 0, 0);
    return true;
  } catch {
    return false;
  }
}

function bufferIsDetachedOrDetachedZero(buffer) {
  if (!buffer) return true;
  if (typeof buffer.detached === 'boolean') return buffer.detached;
  if (buffer.byteLength !== 0) return false;
  return probeBufferUsable(buffer) === false;
}

function isZeroRange(buffer, start, length) {
  const bytes = new Uint8Array(buffer, start, length);
  for (let i = 0; i < length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function assertValidOptions(options) {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createUtf16StringPoolReader: options must be an object');
  }
  return options;
}

function assertByteRange(buffer, byteOffset, byteLength, label) {
  const total = buffer.byteLength;
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`${label}: byteOffset must be a non-negative integer, got ${byteOffset}`);
  }
  if (byteOffset > total) {
    throw new RangeError(`${label}: byteOffset ${byteOffset} exceeds buffer byteLength ${total}`);
  }
  if (!Number.isInteger(byteLength) || byteLength < 0) {
    throw new RangeError(`${label}: byteLength must be a non-negative integer, got ${byteLength}`);
  }
  if (byteLength > total - byteOffset) {
    throw new RangeError(`${label}: range [${byteOffset}, ${byteOffset + byteLength}) exceeds buffer byteLength ${total}`);
  }
}

function normalizeByteSource(input, options, label) {
  const allowShared = options.allowSharedArrayBuffer === true;
  if (input === null || input === undefined) {
    throw new TypeError(`${label}: expected an ArrayBuffer or a TypedArray/DataView byte view`);
  }

  if (isArrayBufferLike(input)) {
    if (input.byteLength === 0 && bufferIsDetachedOrDetachedZero(input)) {
      throw new WxPoolViewError(`${label}: underlying ArrayBuffer is detached`, { code: 'WX_POOL_DETACHED' });
    }
    if (isSharedBuffer(input) && !allowShared) {
      throw new RangeError(`${label}: SharedArrayBuffer is rejected by default on wx (set allowSharedArrayBuffer: true to override)`);
    }
    const byteOffset = options.byteOffset === undefined ? 0 : options.byteOffset;
    const byteLength = options.byteLength === undefined ? input.byteLength - byteOffset : options.byteLength;
    assertByteRange(input, byteOffset, byteLength, label);
    return { buffer: input, byteOffset, byteLength };
  }

  if (ArrayBuffer.isView(input)) {
    if (input instanceof DataView || input.BYTES_PER_ELEMENT === 1) {
      const buffer = input.buffer;
      if (buffer.byteLength === 0 && bufferIsDetachedOrDetachedZero(buffer)) {
        throw new WxPoolViewError(`${label}: underlying ArrayBuffer is detached`, { code: 'WX_POOL_DETACHED' });
      }
      if (isSharedBuffer(buffer) && !allowShared) {
        throw new RangeError(`${label}: view backed by SharedArrayBuffer is rejected by default on wx`);
      }
      const baseOffset = input.byteOffset;
      const baseLength = input.byteLength;
      const relOffset = options.byteOffset === undefined ? 0 : options.byteOffset;
      if (!Number.isInteger(relOffset) || relOffset < 0 || relOffset > baseLength) {
        throw new RangeError(`${label}: byteOffset ${relOffset} out of view bounds (byteLength=${baseLength})`);
      }
      const byteLength = options.byteLength === undefined ? baseLength - relOffset : options.byteLength;
      if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > baseLength - relOffset) {
        throw new RangeError(`${label}: byteLength ${byteLength} out of view bounds (byteLength=${baseLength}, byteOffset=${relOffset})`);
      }
      return { buffer, byteOffset: baseOffset + relOffset, byteLength };
    }
    throw new TypeError(`${label}: byte source TypedArray must have BYTES_PER_ELEMENT === 1 (pass Uint8Array, or pass { offsets, codeUnits } explicitly)`);
  }

  throw new TypeError(`${label}: unsupported source type; expected ArrayBuffer or byte view`);
}

function assertBufferLive(buffer, label) {
  if (bufferIsDetachedOrDetachedZero(buffer)) {
    throw new WxPoolViewError(`${label}: backing ArrayBuffer is detached`, { code: 'WX_POOL_DETACHED' });
  }
}

function assertUint16Array(value, label, allowShared) {
  if (!(value instanceof Uint16Array)) {
    throw new TypeError(`${label}: expected a Uint16Array`);
  }
  if (isSharedBuffer(value.buffer) && !allowShared) {
    throw new RangeError(`${label}: Uint16Array backed by SharedArrayBuffer is rejected by default on wx`);
  }
  if (value.byteOffset % 2 !== 0) {
    throw new RangeError(`${label}: Uint16Array byteOffset ${value.byteOffset} must be 2-byte aligned`);
  }
  if (value.buffer.byteLength < value.byteOffset + value.byteLength) {
    throw new WxPoolViewError(`${label}: backing ArrayBuffer was resized below the view range`, { code: 'WX_POOL_DETACHED' });
  }
  assertBufferLive(value.buffer, `${label} Uint16Array`);
}

function assertUint32Array(value, label, allowShared) {
  if (!(value instanceof Uint32Array)) {
    throw new TypeError(`${label}: expected a Uint32Array`);
  }
  if (isSharedBuffer(value.buffer) && !allowShared) {
    throw new RangeError(`${label}: Uint32Array backed by SharedArrayBuffer is rejected by default on wx`);
  }
  if (value.byteOffset % 4 !== 0) {
    throw new RangeError(`${label}: Uint32Array byteOffset ${value.byteOffset} must be 4-byte aligned`);
  }
  if (value.buffer.byteLength < value.byteOffset + value.byteLength) {
    throw new WxPoolViewError(`${label}: backing ArrayBuffer was resized below the view range`, { code: 'WX_POOL_DETACHED' });
  }
  assertBufferLive(value.buffer, `${label} Uint32Array`);
}

function validateExplicitOffsets(offsets, codeUnits) {
  if (offsets.length < 1) {
    throw new RangeError('createUtf16StringPoolReader: offsets must contain at least one entry');
  }
  let prev = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    const value = offsets[i];
    if (value < prev || value > codeUnits.length) {
      throw new RangeError(`createUtf16StringPoolReader: offsets[${i}] = ${value} out of order or bounds (prev=${prev}, unitCount=${codeUnits.length})`);
    }
    prev = value;
  }
}

function assertCacheSize(value) {
  if (value === undefined) return DEFAULT_CACHE_SIZE;
  if (value === false || value === 0) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`createUtf16StringPoolReader: cacheSize must be a non-negative integer or false, got ${value}`);
  }
  return value;
}

class LruStringCache {
  constructor(capacity) {
    this.capacity = capacity;
    this.map = new Map();
  }

  get(key) {
    if (this.capacity === 0 || !this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    if (this.capacity === 0) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

export function createUtf16StringPoolReader(input, options = undefined) {
  const opts = assertValidOptions(options);
  const label = 'createUtf16StringPoolReader';
  const cacheCapacity = assertCacheSize(opts.cacheSize);
  const allowShared = opts.allowSharedArrayBuffer === true;
  const optOffsets = opts.offsets;
  const optCodeUnits = opts.codeUnits;
  const optUnits = opts.units;
  const optByteOffset = opts.byteOffset;
  const optByteLength = opts.byteLength;
  const optOffsetByteOffset = opts.offsetByteOffset;
  const optOffsetByteLength = opts.offsetByteLength;
  const optCodeUnitByteOffset = opts.codeUnitByteOffset;
  const optCodeUnitByteLength = opts.codeUnitByteLength;
  const optAllowTrailingBytes = opts.allowTrailingBytes;

  if (Array.isArray(input)) {
    throw new TypeError(`${label}: unsupported source type; expected ArrayBuffer, byte view, or { offsets, codeUnits } directory`);
  }
  const inputIsByteSource = input !== null && input !== undefined
    && (isArrayBufferLike(input) || ArrayBuffer.isView(input));
  const optsExplicit = optOffsets !== undefined || optCodeUnits !== undefined || optUnits !== undefined;
  if (optsExplicit && inputIsByteSource) {
    throw new TypeError(`${label}: pass either a byte source (ArrayBuffer/byte view) or a directory ({ offsets, codeUnits }), not both`);
  }

  const explicit = optsExplicit
    || (input && typeof input === 'object' && !isArrayBufferLike(input) && !ArrayBuffer.isView(input));

  if (explicit && (optByteOffset !== undefined || optByteLength !== undefined)) {
    throw new TypeError(`${label}: pass byteOffset/byteLength only with a byte source (ArrayBuffer/byte view), not with a directory ({ offsets, codeUnits })`);
  }
  if (explicit && optAllowTrailingBytes !== undefined) {
    throw new TypeError(`${label}: pass allowTrailingBytes only with an AIR1 byte-source pool, not with a directory ({ offsets, codeUnits })`);
  }
  if (!explicit && (optOffsetByteOffset !== undefined || optOffsetByteLength !== undefined || optCodeUnitByteOffset !== undefined || optCodeUnitByteLength !== undefined)) {
    throw new TypeError(`${label}: pass offsetByteOffset/offsetByteLength/codeUnitByteOffset/codeUnitByteLength only with a directory ({ offsets, codeUnits } or options.offsets/codeUnits), not with a byte source`);
  }

  let byteOffset = 0;
  let byteLength = 0;
  let offsets = null;
  let codeUnits = null;
  let layout = 'directory';
  const lru = new LruStringCache(cacheCapacity);
  let disposed = false;

  if (explicit) {
    layout = 'directory';
    const inputIsDirectoryObject = input !== null && typeof input === 'object' && !isArrayBufferLike(input) && !ArrayBuffer.isView(input);
    if (inputIsDirectoryObject && inputIsByteSource) {
      throw new TypeError(`${label}: pass either a byte source (ArrayBuffer/byte view) or a directory ({ offsets, codeUnits })`);
    }
    const dirObj = inputIsDirectoryObject ? input : null;
    const inOffsets = dirObj ? dirObj.offsets : undefined;
    const inCodeUnits = dirObj ? dirObj.codeUnits : undefined;
    const inUnits = dirObj ? dirObj.units : undefined;
    if (optCodeUnits !== undefined && optUnits !== undefined && optCodeUnits !== optUnits) {
      throw new TypeError(`${label}: options.codeUnits and options.units conflict; pass only one`);
    }
    if (inCodeUnits !== undefined && inUnits !== undefined && inCodeUnits !== inUnits) {
      throw new TypeError(`${label}: directory.codeUnits and directory.units conflict; pass only one`);
    }
    if (optOffsets !== undefined && inOffsets !== undefined && optOffsets !== inOffsets) {
      throw new TypeError(`${label}: options.offsets conflicts with directory.offsets; pass only one`);
    }
    const optUnitsAll = optCodeUnits !== undefined ? optCodeUnits : optUnits;
    const inUnitsAll = inCodeUnits !== undefined ? inCodeUnits : inUnits;
    if (optUnitsAll !== undefined && inUnitsAll !== undefined && optUnitsAll !== inUnitsAll) {
      throw new TypeError(`${label}: options codeUnits conflicts with directory codeUnits; pass only one`);
    }
    const offInput = optOffsets !== undefined ? optOffsets : inOffsets;
    const unitInput = optUnitsAll !== undefined ? optUnitsAll : inUnitsAll;

    if (offInput instanceof Uint32Array) {
      if (optOffsetByteOffset !== undefined || optOffsetByteLength !== undefined) {
        throw new TypeError(`${label}: pass offsetByteOffset/offsetByteLength only with a byte range, not with a Uint32Array offsets view`);
      }
      offsets = offInput;
    } else {
      const offNorm = normalizeByteSource(offInput, { allowSharedArrayBuffer: allowShared, byteOffset: optOffsetByteOffset, byteLength: optOffsetByteLength }, `${label} offsets`);
      if (offNorm.byteOffset % 4 !== 0 || offNorm.byteLength % 4 !== 0) {
        throw new RangeError(`${label}: offsets byte range must be 4-byte aligned (byteOffset=${offNorm.byteOffset}, byteLength=${offNorm.byteLength})`);
      }
      offsets = new Uint32Array(offNorm.buffer, offNorm.byteOffset, offNorm.byteLength / 4);
    }
    if (unitInput instanceof Uint16Array) {
      if (optCodeUnitByteOffset !== undefined || optCodeUnitByteLength !== undefined) {
        throw new TypeError(`${label}: pass codeUnitByteOffset/codeUnitByteLength only with a byte range, not with a Uint16Array codeUnits view`);
      }
      codeUnits = unitInput;
    } else {
      const unitNorm = normalizeByteSource(unitInput, { allowSharedArrayBuffer: allowShared, byteOffset: optCodeUnitByteOffset, byteLength: optCodeUnitByteLength }, `${label} codeUnits`);
      if (unitNorm.byteOffset % 2 !== 0 || unitNorm.byteLength % 2 !== 0) {
        throw new RangeError(`${label}: codeUnits byte range must be 2-byte aligned (byteOffset=${unitNorm.byteOffset}, byteLength=${unitNorm.byteLength})`);
      }
      codeUnits = new Uint16Array(unitNorm.buffer, unitNorm.byteOffset, unitNorm.byteLength / 2);
    }
    if (offInput instanceof Uint32Array) assertUint32Array(offInput, `${label} offsets`, allowShared);
    if (unitInput instanceof Uint16Array) assertUint16Array(unitInput, `${label} codeUnits`, allowShared);
    validateExplicitOffsets(offsets, codeUnits);
  } else {
    const source = normalizeByteSource(input, { byteOffset: optByteOffset, byteLength: optByteLength, allowSharedArrayBuffer: allowShared }, label);
    const buffer = source.buffer;
    byteOffset = source.byteOffset;
    byteLength = source.byteLength;

    if (byteOffset % 2 !== 0) {
      throw new RangeError(`${label}: byteOffset ${byteOffset} must be 2-byte aligned for Uint16Array code-unit views on wx`);
    }

    layout = 'air1-pool';
    if (byteLength < POOL_HEADER_SIZE) {
      throw new RangeError(`${label}: AIR1 string pool requires at least ${POOL_HEADER_SIZE} header bytes, got byteLength ${byteLength}`);
    }
    const headerView = new DataView(buffer, byteOffset, POOL_HEADER_SIZE);
    const stringCount = headerView.getUint32(0, true);
    const unitCount = headerView.getUint32(4, true);
    const reserved = headerView.getUint32(8, true);
    if (reserved !== 0) {
      throw new Error(`${label}: pool reserved header field must be 0, got ${reserved}`);
    }

    const offsetCount = stringCount + 1;
    const expectedByteLength = POOL_HEADER_SIZE + offsetCount * 4 + unitCount * 2;
    if (expectedByteLength > byteLength) {
      throw new RangeError(`${label}: pool byteLength ${byteLength} smaller than required ${expectedByteLength} (stringCount=${stringCount}, unitCount=${unitCount})`);
    }
    const trailing = byteLength - expectedByteLength;
    if (trailing > 0 && optAllowTrailingBytes !== true) {
      const tailStart = byteOffset + expectedByteLength;
      if (trailing > 3 || !isZeroRange(buffer, tailStart, trailing)) {
        throw new RangeError(`${label}: unexpected trailing bytes (${trailing}) after AIR1 string pool (expected ${expectedByteLength} bytes)`);
      }
    }

    const offsetsAbs = byteOffset + POOL_HEADER_SIZE;
    const unitsAbs = offsetsAbs + offsetCount * 4;
    if (offsetsAbs % 4 !== 0) {
      throw new RangeError(`${label}: offsets byteOffset ${offsetsAbs} is not 4-byte aligned (Uint32Array alignment requirement on wx)`);
    }
    if (unitsAbs % 2 !== 0) {
      throw new RangeError(`${label}: code units byteOffset ${unitsAbs} is not 2-byte aligned`);
    }

    offsets = new Uint32Array(buffer, offsetsAbs, offsetCount);
    codeUnits = new Uint16Array(buffer, unitsAbs, unitCount);

    let prev = 0;
    for (let i = 0; i < offsetCount; i += 1) {
      const value = offsets[i];
      if (value < prev || value > unitCount) {
        throw new RangeError(`${label}: corrupt offsets[${i}] = ${value} (prev=${prev}, unitCount=${unitCount})`);
      }
      prev = value;
    }
  }

  const bufferA = codeUnits.buffer;
  const bufferB = offsets.buffer;
  const codeEndAbs = codeUnits.byteOffset + codeUnits.byteLength;
  const offsetsEndAbs = offsets.byteOffset + offsets.byteLength;

  function assertIntact() {
    if (disposed) {
      throw new WxPoolViewError('Utf16StringPoolReader has been disposed (call dispose() only when the view is no longer needed)', { code: 'WX_POOL_DISPOSED' });
    }
    if (bufferIsDetachedOrDetachedZero(bufferA) || bufferIsDetachedOrDetachedZero(bufferB)) {
      throw new WxPoolViewError('Utf16StringPoolReader backing ArrayBuffer is detached (byteLength=0); re-mount the IR pool with a fresh ArrayBuffer before reading strings', { code: 'WX_POOL_DETACHED' });
    }
    if (bufferA.byteLength < codeEndAbs || bufferB.byteLength < offsetsEndAbs) {
      throw new WxPoolViewError('Utf16StringPoolReader backing ArrayBuffer was resized below the pool range; re-mount the IR pool view', { code: 'WX_POOL_DETACHED' });
    }
    return true;
  }

  function countOf() {
    assertIntact();
    return Math.max(0, offsets.length - 1);
  }

  function checkIndex(index) {
    const count = countOf();
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw new RangeError(`Utf16StringPoolReader: string index ${index} out of range [0, ${count})`);
    }
  }

  function stringRange(index) {
    checkIndex(index);
    const start = offsets[index];
    const end = offsets[index + 1];
    if (start > end || end > codeUnits.length) {
      throw new WxPoolViewError(`Utf16StringPoolReader: offsets[${index}..${index + 1}] = [${start}, ${end}) out of bounds (unitCount=${codeUnits.length}); re-mount the IR pool view`, { code: 'WX_POOL_CORRUPT' });
    }
    return { start, end, len: end - start };
  }

  const reader = {
    get size() {
      return countOf();
    },
    get count() {
      return countOf();
    },
    get cacheSize() {
      return lru.capacity;
    },
    get cacheEntryCount() {
      return lru.size;
    },
    get layout() {
      return layout;
    },
    get codeUnits() {
      assertIntact();
      return codeUnits;
    },
    get offsets() {
      assertIntact();
      return offsets;
    },
    isViewIntact() {
      if (disposed) return false;
      try {
        assertIntact();
        return true;
      } catch {
        return false;
      }
    },
    assertIntact() {
      return assertIntact();
    },
    dispose() {
      disposed = true;
      lru.clear();
    },
    clearCache() {
      assertIntact();
      lru.clear();
    },
    lengthOf(index) {
      return stringRange(index).len;
    },
    codeUnitAt(index, charIdx) {
      const { start, len } = stringRange(index);
      if (!Number.isInteger(charIdx) || charIdx < 0 || charIdx >= len) {
        throw new RangeError(`codeUnitAt: charIdx ${charIdx} out of range [0, ${len}) for string ${index}`);
      }
      return codeUnits[start + charIdx];
    },
    charCodeAt(index, charIdx) {
      return reader.codeUnitAt(index, charIdx);
    },
    equalsAscii(index, asciiString) {
      if (typeof asciiString !== 'string') throw new TypeError('equalsAscii: asciiString must be a string');
      const { start, len } = stringRange(index);
      if (asciiString.length !== len) return false;
      for (let i = 0; i < len; i += 1) {
        const expected = asciiString.charCodeAt(i);
        if (expected > 0x7f || codeUnits[start + i] !== expected) return false;
      }
      return true;
    },
    equalsString(index, jsString) {
      if (typeof jsString !== 'string') throw new TypeError('equalsString: jsString must be a string');
      const { start, len } = stringRange(index);
      if (jsString.length !== len) return false;
      for (let i = 0; i < len; i += 1) {
        if (codeUnits[start + i] !== jsString.charCodeAt(i)) return false;
      }
      return true;
    },
    fillUint16View(index, targetUint16Array, offset = 0) {
      if (!(targetUint16Array instanceof Uint16Array)) {
        throw new TypeError('fillUint16View: targetUint16Array must be a Uint16Array');
      }
      const { start, len } = stringRange(index);
      if (bufferIsDetachedOrDetachedZero(targetUint16Array.buffer)) {
        throw new WxPoolViewError('fillUint16View: target Uint16Array backing buffer is detached', { code: 'WX_POOL_DETACHED' });
      }
      if (!Number.isInteger(offset) || offset < 0 || offset > targetUint16Array.length || len > targetUint16Array.length - offset) {
        throw new RangeError(`fillUint16View: cannot write ${len} code units at offset ${offset} of target length ${targetUint16Array.length}`);
      }
      targetUint16Array.set(codeUnits.subarray(start, start + len), offset);
      return len;
    },
    materializeString(index) {
      const { start, end } = stringRange(index);
      if (cacheCapacity > 0) {
        const cached = lru.get(index);
        if (cached !== undefined) return cached;
      }
      if (end === start) return '';
      const parts = [];
      for (let pos = start; pos < end; pos += CHUNK_SIZE) {
        const next = Math.min(end, pos + CHUNK_SIZE);
        parts.push(String.fromCharCode.apply(null, codeUnits.subarray(pos, next)));
      }
      const value = parts.length === 1 ? parts[0] : parts.join('');
      if (cacheCapacity > 0) lru.set(index, value);
      return value;
    },
  };

  return reader;
}
