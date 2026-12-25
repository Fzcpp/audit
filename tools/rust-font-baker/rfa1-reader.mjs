export const RFA1_MAGIC = 'RFA1';
export const RFA1_VERSION = 1;
export const RFA1_HEADER_BYTES = 96;
export const RFA1_FLAG_KERN = 1 << 0;

const RFA1_KNOWN_FLAGS = RFA1_FLAG_KERN;
const MAX_CODE_POINT = 0x10ffff;

function decodeError(message) {
  return new RangeError(`RFA1 decode error: ${message}`);
}

function fnv1a32(bytes, start, end) {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function normalizeCodePoint(value) {
  if (typeof value === 'string' && value.length > 0) {
    const cp = value.codePointAt(0);
    return cp !== undefined && cp <= MAX_CODE_POINT ? cp : -1;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value;
  }
  return -1;
}

function toAlignedBytes(input) {
  if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    if (input.byteOffset % 4 === 0) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    const src = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    return new Uint8Array(src);
  }
  throw new TypeError('RFA1 decode error: expected ArrayBuffer or Uint8Array');
}

export function decodeRfa1(input) {
  return decodeRfa1Inner(input);
}

function decodeRfa1Inner(input) {
  const rawLength = input != null && typeof input.byteLength === 'number' ? input.byteLength : -1;
  if (rawLength < RFA1_HEADER_BYTES) {
    throw decodeError(`truncated buffer (${rawLength} < ${RFA1_HEADER_BYTES} bytes)`);
  }

  const bytes = toAlignedBytes(input);
  if (bytes[0] !== 0x52 || bytes[1] !== 0x46 || bytes[2] !== 0x41 || bytes[3] !== 0x31) {
    throw decodeError('bad magic (expected "RFA1")');
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== RFA1_VERSION) throw decodeError(`unsupported version ${version} (expected ${RFA1_VERSION})`);

  const faceIndex = dv.getUint32(8, true);
  const flags = dv.getUint32(12, true);
  if ((flags & ~RFA1_KNOWN_FLAGS) !== 0) throw decodeError(`unknown flags bits set: 0x${flags.toString(16)}`);

  const headerByteLength = dv.getUint32(16, true);
  if (headerByteLength !== RFA1_HEADER_BYTES) throw decodeError(`headerByteLength ${headerByteLength} != ${RFA1_HEADER_BYTES}`);

  const totalByteLength = dv.getUint32(20, true);
  if (totalByteLength !== bytes.byteLength) {
    throw decodeError(`totalByteLength ${totalByteLength} does not match input byteLength ${bytes.byteLength} (truncated or trailing bytes)`);
  }
  if (totalByteLength % 4 !== 0) throw decodeError(`totalByteLength ${totalByteLength} is not 4-byte aligned`);

  const unitsPerEm = dv.getFloat32(24, true);
  const fontSizePx = dv.getFloat32(28, true);
  const ascentPx = dv.getFloat32(32, true);
  const descentPx = dv.getFloat32(36, true);
  const lineGapPx = dv.getFloat32(40, true);
  const normalLineHeightPx = dv.getFloat32(44, true);
  const codePointCount = dv.getUint32(48, true);
  const kernCount = dv.getUint32(52, true);
  const letterSpacingPx = dv.getFloat32(56, true);
  const glyph0AdvancePx = dv.getFloat32(60, true);
  const fontHash = dv.getUint32(64, true);
  const fontSha256Lo = dv.getUint32(68, true);
  const payloadChecksum = dv.getUint32(72, true);
  const payloadByteOffset = dv.getUint32(76, true);
  const codePointByteOffset = dv.getUint32(80, true);
  const advanceByteOffset = dv.getUint32(84, true);
  const kernByteOffset = dv.getUint32(88, true);
  const reserved = dv.getUint32(92, true);

  if (reserved !== 0) throw decodeError(`non-zero reserved header field ${reserved}`);
  for (const [name, v] of [
    ['unitsPerEm', unitsPerEm],
    ['fontSizePx', fontSizePx],
    ['ascentPx', ascentPx],
    ['descentPx', descentPx],
    ['lineGapPx', lineGapPx],
    ['normalLineHeightPx', normalLineHeightPx],
    ['letterSpacingPx', letterSpacingPx],
    ['glyph0AdvancePx', glyph0AdvancePx],
  ]) {
    if (!Number.isFinite(v)) throw decodeError(`${name} is not finite (${v})`);
  }
  if (unitsPerEm < 0 || fontSizePx < 0) throw decodeError(`unitsPerEm (${unitsPerEm}) and fontSizePx (${fontSizePx}) must be >= 0`);

  const hasKern = (flags & RFA1_FLAG_KERN) !== 0;
  if (hasKern !== (kernCount > 0)) {
    throw decodeError(`flags bit0 (${hasKern}) disagrees with kernCount ${kernCount}`);
  }

  const expectedCodePointOffset = RFA1_HEADER_BYTES;
  const expectedAdvanceOffset = expectedCodePointOffset + 4 * codePointCount;
  const mappedByteOffset = expectedAdvanceOffset + 4 * codePointCount;
  const expectedKernOffset = (mappedByteOffset + codePointCount + 3) & ~3;
  const expectedTotalLength = (expectedKernOffset + 12 * kernCount + 3) & ~3;

  if (payloadByteOffset !== RFA1_HEADER_BYTES) throw decodeError(`payloadByteOffset ${payloadByteOffset} != ${RFA1_HEADER_BYTES}`);
  if (codePointByteOffset !== expectedCodePointOffset) throw decodeError(`codePointByteOffset ${codePointByteOffset} != ${expectedCodePointOffset}`);
  if (advanceByteOffset !== expectedAdvanceOffset) throw decodeError(`advanceByteOffset ${advanceByteOffset} != ${expectedAdvanceOffset}`);
  if (kernByteOffset !== expectedKernOffset) throw decodeError(`kernByteOffset ${kernByteOffset} != ${expectedKernOffset}`);
  if (expectedTotalLength !== totalByteLength) {
    throw decodeError(`totalByteLength ${totalByteLength} != expected layout size ${expectedTotalLength}`);
  }

  for (let p = mappedByteOffset + codePointCount; p < kernByteOffset; p += 1) {
    if (bytes[p] !== 0) throw decodeError(`non-zero alignment padding byte at offset ${p}`);
  }

  const actualChecksum = fnv1a32(bytes, RFA1_HEADER_BYTES, totalByteLength);
  if (actualChecksum !== payloadChecksum) {
    throw decodeError(`payload checksum mismatch (expected 0x${payloadChecksum.toString(16)}, got 0x${actualChecksum.toString(16)})`);
  }

  const buffer = bytes.buffer;
  const baseByteOffset = bytes.byteOffset;
  const codePointU32 = new Uint32Array(buffer, baseByteOffset + codePointByteOffset, codePointCount);
  const advanceF32 = new Float32Array(buffer, baseByteOffset + advanceByteOffset, codePointCount);
  const mappedFlagsU8 = new Uint8Array(buffer, baseByteOffset + mappedByteOffset, codePointCount);
  const kernLeftU32 = new Uint32Array(buffer, baseByteOffset + kernByteOffset, kernCount);
  const kernRightU32 = new Uint32Array(buffer, baseByteOffset + kernByteOffset + 4 * kernCount, kernCount);
  const kernF32 = new Float32Array(buffer, baseByteOffset + kernByteOffset + 8 * kernCount, kernCount);

  for (let i = 0; i < codePointCount; i += 1) {
    const cp = codePointU32[i];
    if (cp > MAX_CODE_POINT) throw decodeError(`codePointU32[${i}] = ${cp} out of range`);
    if (i > 0 && cp <= codePointU32[i - 1]) {
      throw decodeError(`codePointU32 must be strictly increasing at index ${i} (${cp} <= ${codePointU32[i - 1]})`);
    }
    const adv = advanceF32[i];
    if (!Number.isFinite(adv)) throw decodeError(`advanceF32[${i}] is not finite (${adv})`);
    if (mappedFlagsU8[i] > 1) throw decodeError(`mappedFlags[${i}] must be 0 or 1, got ${mappedFlagsU8[i]}`);
  }

  let prevL = -1;
  let prevR = -1;
  for (let i = 0; i < kernCount; i += 1) {
    const l = kernLeftU32[i];
    const r = kernRightU32[i];
    const v = kernF32[i];
    if (l > MAX_CODE_POINT || r > MAX_CODE_POINT) throw decodeError(`kern pair code point out of range at index ${i} (${l}, ${r})`);
    if (i > 0 && (l < prevL || (l === prevL && r <= prevR))) {
      throw decodeError(`kern pairs must be strictly sorted by (left, right) at index ${i} (${l}, ${r})`);
    }
    if (!Number.isFinite(v) || v === 0) {
      throw decodeError(`kernF32[${i}] must be finite and non-zero (got ${v})`);
    }
    prevL = l;
    prevR = r;
  }

  const metrics = {
    unitsPerEm,
    fontSizePx,
    ascentPx,
    descentPx,
    lineGapPx,
    normalLineHeightPx,
    lineHeightPx: normalLineHeightPx,
  };

  const table = {
    magic: RFA1_MAGIC,
    version,
    faceIndex,
    flags,
    headerByteLength,
    totalByteLength,
    byteLength: totalByteLength,
    hasKerning: hasKern,
    includeKerning: hasKern,
    unitsPerEm,
    fontSizePx,
    ascentPx,
    descentPx,
    lineGapPx,
    normalLineHeightPx,
    lineHeightPx: normalLineHeightPx,
    letterSpacingPx,
    letterSpacing: letterSpacingPx,
    glyph0AdvancePx,
    fontHash,
    fontSha256Lo,
    codePointCount,
    advanceCount: codePointCount,
    glyphCount: codePointCount,
    kernCount,
    metrics,
    fontMetrics: metrics,
    codePointU32,
    codePoints: codePointU32,
    advanceF32,
    advanceData: advanceF32,
    advances: advanceF32,
    mappedFlags: mappedFlagsU8,
    kernLeftU32,
    kernRightU32,
    kernF32,
  };
  return table;
}

export const decodeRfa1Binary = decodeRfa1;

export function lookupAdvance(table, codePoint) {
  const cp = normalizeCodePoint(codePoint);
  if (cp < 0) return undefined;
  const keys = table.codePointU32 || table.codePoints;
  const values = table.advanceF32 || table.advanceData || table.advances;
  const n = keys.length;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = keys[mid];
    if (v === cp) return values[mid];
    if (v < cp) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export function lookupKern(table, leftCodePoint, rightCodePoint) {
  if (table.hasKerning === false || table.kernCount === 0) return 0;
  const l = normalizeCodePoint(leftCodePoint);
  const r = normalizeCodePoint(rightCodePoint);
  if (l < 0 || r < 0) return 0;
  const lefts = table.kernLeftU32;
  const rights = table.kernRightU32;
  const vals = table.kernF32;
  const n = lefts.length;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const ml = lefts[mid];
    if (ml < l) {
      lo = mid + 1;
    } else if (ml > l) {
      hi = mid - 1;
    } else {
      const mr = rights[mid];
      if (mr < r) lo = mid + 1;
      else if (mr > r) hi = mid - 1;
      else return vals[mid];
    }
  }
  return 0;
}

export function getAdvance(table, codePoint, options = undefined) {
  const adv = lookupAdvance(table, codePoint);
  if (adv === undefined) {
    if (options && options.missing === 'glyph0') return table.glyph0AdvancePx;
    return undefined;
  }
  return adv;
}

export function getKerning(table, leftCodePoint, rightCodePoint) {
  return lookupKern(table, leftCodePoint, rightCodePoint);
}

export function isMappedCodePoint(table, codePoint) {
  const cp = normalizeCodePoint(codePoint);
  if (cp < 0) return false;
  const keys = table.codePointU32;
  const n = keys.length;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = keys[mid];
    if (v === cp) {
      return table.mappedFlags ? table.mappedFlags[mid] === 1 : true;
    }
    if (v < cp) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

export function getAdvanceStep(table, codePoint, prevCodePoint = -1, options = undefined) {
  let base = lookupAdvance(table, codePoint);
  if (base === undefined) {
    const fallbackAdvance = options && options.fallbackAdvance !== undefined ? options.fallbackAdvance : undefined;
    if (fallbackAdvance !== undefined && fallbackAdvance !== null && Number.isFinite(Number(fallbackAdvance))) {
      base = Number(fallbackAdvance);
    } else if (options && options.missing === 'glyph0') {
      base = table.glyph0AdvancePx;
    } else {
      return undefined;
    }
  }
  let ls = table.letterSpacingPx || 0;
  if (options && options.letterSpacing !== undefined) ls = Number(options.letterSpacing);
  else if (options && options.letterSpacingPx !== undefined) ls = Number(options.letterSpacingPx);
  const prev = prevCodePoint === undefined || prevCodePoint === null ? -1 : normalizeCodePoint(prevCodePoint);
  const kern = prev >= 0 ? lookupKern(table, prev, normalizeCodePoint(codePoint)) : 0;
  return base + kern + ls;
}

export function fillAdvances(textOrCodePoints, table, outFloat32Array, options = undefined) {
  if (table == null || typeof table !== 'object' || !table.codePointU32) {
    throw new TypeError('fillAdvances: table must be a decoded RFA1 table (pass (text, table, out, options) or use createRfa1AdvanceProvider(table).fillAdvances(text, out, options))');
  }
  if (outFloat32Array == null || typeof outFloat32Array.length !== 'number') {
    throw new TypeError('fillAdvances requires a preallocated Float32Array (or typed array) out');
  }
  const opts = options || {};
  const onMissing = opts.onMissing !== undefined ? opts.onMissing : 'abort';
  if (onMissing !== 'abort' && onMissing !== 'nan' && onMissing !== 'fallback') {
    throw new RangeError(`fillAdvances unknown onMissing "${onMissing}" (expected 'abort' | 'nan' | 'fallback')`);
  }
  if (onMissing === 'fallback' && (opts.fallbackAdvance === undefined || opts.fallbackAdvance === null)) {
    throw new RangeError("fillAdvances onMissing 'fallback' requires an explicit finite fallbackAdvance (it never silently falls back to glyph0/0)");
  }
  let fallbackAdvance = opts.fallbackAdvance !== undefined && opts.fallbackAdvance !== null ? Number(opts.fallbackAdvance) : undefined;
  if (fallbackAdvance !== undefined && !Number.isFinite(fallbackAdvance)) {
    throw new RangeError(`fillAdvances fallbackAdvance must be finite, got ${opts.fallbackAdvance}`);
  }
  let letterSpacingPx = table.letterSpacingPx || 0;
  if (opts.letterSpacing !== undefined) letterSpacingPx = Number(opts.letterSpacing);
  else if (opts.letterSpacingPx !== undefined) letterSpacingPx = Number(opts.letterSpacingPx);
  if (!Number.isFinite(letterSpacingPx)) throw new RangeError(`fillAdvances letterSpacing must be finite, got ${letterSpacingPx}`);

  const hasKern = table.hasKerning !== false && table.kernCount > 0;
  const keys = table.codePointU32;
  const advs = table.advanceF32 || table.advanceData || table.advances;
  const n = keys.length;
  const lefts = table.kernLeftU32;
  const rights = table.kernRightU32;
  const kvals = table.kernF32;
  const kn = lefts ? lefts.length : 0;
  const useKern = hasKern && kn > 0;

  let prevCp = -1;
  let count = 0;
  let missingCount = 0;

  const writeCp = (cpRaw) => {
    const cp = normalizeCodePoint(cpRaw);
    if (cp < 0) throw new RangeError(`fillAdvances invalid code point ${cpRaw}`);
    if (count >= outFloat32Array.length) {
      throw new RangeError(`fillAdvances: out length ${outFloat32Array.length} is smaller than code point count (>= ${count + 1})`);
    }
    let lo = 0;
    let hi = n - 1;
    let base;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = keys[mid];
      if (v === cp) {
        base = advs[mid];
        break;
      }
      if (v < cp) lo = mid + 1;
      else hi = mid - 1;
    }

    let kern = 0;
    if (useKern && prevCp >= 0) {
      let klo = 0;
      let khi = kn - 1;
      while (klo <= khi) {
        const km = (klo + khi) >>> 1;
        const ml = lefts[km];
        if (ml < prevCp) klo = km + 1;
        else if (ml > prevCp) khi = km - 1;
        else {
          const mr = rights[km];
          if (mr < cp) klo = km + 1;
          else if (mr > cp) khi = km - 1;
          else {
            kern = kvals[km];
            break;
          }
        }
      }
    }

    if (base === undefined) {
      if (fallbackAdvance !== undefined) {
        base = fallbackAdvance;
      } else if (onMissing === 'nan') {
        outFloat32Array[count] = NaN;
        missingCount += 1;
        count += 1;
        prevCp = cp;
        return true;
      } else {
        outFloat32Array[count] = NaN;
        return false;
      }
    }

    outFloat32Array[count] = base + kern + letterSpacingPx;
    count += 1;
    prevCp = cp;
    return true;
  };

  if (typeof textOrCodePoints === 'string' || textOrCodePoints instanceof String) {
    const value = String(textOrCodePoints);
    let cpTotal = 0;
    for (let i = 0; i < value.length; i += 1) {
      const c = value.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
        const c2 = value.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) i += 1;
      }
      cpTotal += 1;
    }
    if (outFloat32Array.length < cpTotal) {
      throw new RangeError(`fillAdvances: out length ${outFloat32Array.length} is smaller than text codePoint count ${cpTotal}`);
    }
    for (let i = 0; i < value.length;) {
      const cp = value.codePointAt(i);
      if (!writeCp(cp)) return -1;
      i += cp > 0xffff ? 2 : 1;
    }
  } else if (textOrCodePoints != null && typeof textOrCodePoints.length === 'number' && typeof textOrCodePoints !== 'function') {
    const len = textOrCodePoints.length;
    if (outFloat32Array.length < len) {
      throw new RangeError(`fillAdvances: out length ${outFloat32Array.length} is smaller than input length ${len}`);
    }
    for (let i = 0; i < len; i += 1) {
      if (!writeCp(textOrCodePoints[i])) return -1;
    }
  } else if (textOrCodePoints != null && typeof textOrCodePoints[Symbol.iterator] === 'function') {
    for (const item of textOrCodePoints) {
      if (!writeCp(item)) return -1;
    }
  } else if (textOrCodePoints === null || textOrCodePoints === undefined) {
    return 0;
  } else {
    throw new TypeError('fillAdvances expects a string, code point array/typed array, or iterable of code points');
  }

  return missingCount > 0 ? -1 : count;
}

export function measureTextWidth(table, text, options = undefined) {
  const opts = options || {};
  let letterSpacingPx = table.letterSpacingPx || 0;
  if (opts.letterSpacing !== undefined) letterSpacingPx = Number(opts.letterSpacing);
  else if (opts.letterSpacingPx !== undefined) letterSpacingPx = Number(opts.letterSpacingPx);
  const fallbackAdvance = opts.fallbackAdvance !== undefined && opts.fallbackAdvance !== null ? Number(opts.fallbackAdvance) : undefined;
  if (letterSpacingPx !== letterSpacingPx || (fallbackAdvance !== undefined && !Number.isFinite(fallbackAdvance))) {
    throw new RangeError('measureTextWidth letterSpacing and fallbackAdvance must be finite');
  }
  const value = text == null ? '' : String(text);
  let total = 0;
  let prev = -1;
  for (let i = 0; i < value.length;) {
    const cp = value.codePointAt(i);
    let base = lookupAdvance(table, cp);
    if (base === undefined) {
      if (fallbackAdvance !== undefined) base = fallbackAdvance;
      else return null;
    }
    total += base + (prev >= 0 ? lookupKern(table, prev, cp) : 0) + letterSpacingPx;
    prev = cp;
    i += cp > 0xffff ? 2 : 1;
  }
  return total;
}

export function createRfa1AdvanceProvider(tableOrBuffer, defaultOptions = undefined) {
  const table = tableOrBuffer && tableOrBuffer.codePointU32 ? tableOrBuffer : decodeRfa1(tableOrBuffer);
  const baseOpts = defaultOptions || {};
  const defaultFontKeyId = baseOpts.fontKeyId;
  const hasKern = Boolean(table.hasKerning && table.kernCount > 0);
  // Single-face table: fontKeyId is accepted for L1/AdvanceCache/penRun compatibility and ignored
  // for lookup (this table only carries metrics for its single baked face; unmapped fk uses same table).
  function getKerningPair(a, b, c) {
    let left;
    let right;
    if (c !== undefined) {
      left = b;
      right = c;
    } else {
      left = a;
      right = b;
    }
    return lookupKern(table, left, right);
  }
  function kerningResolver(fontKeyId, left, right) {
    return lookupKern(table, left, right);
  }
  function resolveBaseAdvance(_fontKeyId, cp) {
    return lookupAdvance(table, cp);
  }
  function getCharAdvance(fontKeyIdOrCp, maybeCp) {
    const cp = maybeCp !== undefined ? maybeCp : fontKeyIdOrCp;
    return lookupAdvance(table, cp);
  }
  function getAdvanceCompat(a, b) {
    const cp = b !== undefined ? b : a;
    return lookupAdvance(table, cp);
  }
  return {
    table,
    fontKeyId: defaultFontKeyId,
    usesStaticPrebaked: true,
    isRuntimeCharCache: false,
    hasKerning: hasKern,
    resolveBaseAdvance,
    getCharAdvance,
    getAdvance: getAdvanceCompat,
    getAdvanceStep: (cp, prevCp, opts) => getAdvanceStep(table, cp, prevCp, { ...baseOpts, ...(opts || {}) }),
    getKerning: getKerningPair,
    kerningResolver,
    getKerningForFont: (_fontKeyId, left, right) => lookupKern(table, left, right),
    isMappedCodePoint: (cp) => isMappedCodePoint(table, cp),
    fillAdvances: (text, out, opts) => fillAdvances(text, table, out, { ...baseOpts, ...(opts || {}) }),
    fillAdvancesForFont: (fontKeyId, text, out, opts) => fillAdvances(text, table, out, { ...baseOpts, ...(opts || {}) }),
    measureTextWidth: (text, opts) => measureTextWidth(table, text, { ...baseOpts, ...(opts || {}) }),
  };
}

export const fillTextAdvances = fillAdvances;
