import { MAGIC, FIXED_HEADER_SIZE, DIRECTORY_ENTRY_SIZE, FORMAT_VERSION } from '../ir/container.mjs';
import { encodeUtf8 } from '../ir/bytes.mjs';
import {
  EXPECTED_SCHEMA_HASH,
  SEC_ENV_BIND,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_NODES,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
  ENV_BIND_STRIDE,
  TEMPLATE_STRIDE,
  NODE_STRIDE,
  SLOT_STRIDE,
  DRAW_PLAN_STRIDE,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_OP_STRIDE,
  TEMPLATE_EXT_STRIDE,
  SLOT_META_EXT_STRIDE,
  STATE_META_EXT_STRIDE,
  U32_NONE,
  DIRTY_CLASS_ALL,
  SLOT_ALLOWED_FLAGS,
  PATCH_VALUE_SPEC,
} from '../ir-loader/format.mjs';

export { EXPECTED_SCHEMA_HASH };

export const MANIFEST_SCHEMA_VERSION = 'compiled-ir-manifest-1';
export const SYNTHETIC_SLOT_OFFSETS_MODE = 'synthetic-layout-v1';
export const SYNTHETIC_SLOT_WARNING = '该包使用 synthetic-layout-v1 合成槽位偏移，仅用于结构/协议冒烟，不可直接宣称像素级槽位映射已完成';
export const SYNTHETIC_SLOT_WARNING_TAG = 'syntheticSlotOffsets=true (synthetic-layout-v1): slot offsets are synthetic placeholders, not pixel-verified field offsets';
export const TEMPLATE_FLAG_SYNTHETIC_SLOTS = 0x01;
export const MAX_INSTANCE_BLOCK_BYTES = 65536;
export const MAX_SECTION_COUNT = Math.floor((0xffff - FIXED_HEADER_SIZE) / DIRECTORY_ENTRY_SIZE);

export const SECTION_NAMES = Object.freeze({
  [SEC_ENV_BIND]: 'SEC_ENV_BIND',
  [SEC_STRINGS]: 'SEC_STRINGS',
  [SEC_TEMPLATES]: 'SEC_TEMPLATES',
  [SEC_NODES]: 'SEC_NODES',
  [SEC_SLOTS]: 'SEC_SLOTS',
  [SEC_DRAW_PLAN]: 'SEC_DRAW_PLAN',
  [SEC_STATE_PATCH_DIR]: 'SEC_STATE_PATCH_DIR',
  [SEC_STATE_PATCH_OPS]: 'SEC_STATE_PATCH_OPS',
  [SEC_STYLE_POOL_F32]: 'SEC_STYLE_POOL_F32',
  [SEC_STYLE_POOL_U32]: 'SEC_STYLE_POOL_U32',
  [SEC_STYLE_POOL_U16]: 'SEC_STYLE_POOL_U16',
  [SEC_STYLE_POOL_U8]: 'SEC_STYLE_POOL_U8',
  [SEC_TEMPLATE_EXT]: 'SEC_TEMPLATE_EXT',
  [SEC_SLOT_META_EXT]: 'SEC_SLOT_META_EXT',
  [SEC_STATE_META_EXT]: 'SEC_STATE_META_EXT',
});

// Known sections strictly validated for stride/length; unknown extensions are skipped per ADR-019.
export const SECTION_STRIDES = Object.freeze({
  [SEC_ENV_BIND]: ENV_BIND_STRIDE,
  [SEC_TEMPLATES]: TEMPLATE_STRIDE,
  [SEC_NODES]: NODE_STRIDE,
  [SEC_SLOTS]: SLOT_STRIDE,
  [SEC_DRAW_PLAN]: DRAW_PLAN_STRIDE,
  [SEC_STATE_PATCH_DIR]: STATE_PATCH_DIR_STRIDE,
  [SEC_STATE_PATCH_OPS]: STATE_PATCH_OP_STRIDE,
  [SEC_STYLE_POOL_F32]: 4,
  [SEC_STYLE_POOL_U32]: 4,
  [SEC_STYLE_POOL_U16]: 2,
  [SEC_STYLE_POOL_U8]: 1,
  [SEC_TEMPLATE_EXT]: TEMPLATE_EXT_STRIDE,
  [SEC_SLOT_META_EXT]: SLOT_META_EXT_STRIDE,
  [SEC_STATE_META_EXT]: STATE_META_EXT_STRIDE,
});

export const REQUIRED_SECTION_TYPES = Object.freeze([
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_SLOTS,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
]);

const CONTAINER_ALLOWED_FLAGS = 0x0b;
const KNOWN_STRICT_TYPES = new Set([...Object.keys(SECTION_STRIDES).map(Number), SEC_STRINGS]);
const REQUIRED_SET = new Set(REQUIRED_SECTION_TYPES);
const TARGET_TYPE_BYTES_LOOKUP = Object.freeze({ 1: 4, 2: 4, 3: 4, 4: 2, 5: 1, 6: 2 });
const VALUE_TYPE_POOL_KEY = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'u32', 4: 'u16', 5: 'u8', 6: 'u16' });
const MAX_REPORTED_PER_KIND = 32;

export class PackageValidationError extends Error {
  constructor(message, result) {
    super(message);
    this.name = 'PackageValidationError';
    this.result = result;
    this.errors = result.errors;
    this.warnings = result.warnings;
    this.info = result.info;
  }
}

function finishResult(result, throwOnError, label) {
  result.ok = result.errors.length === 0;
  if (!result.ok && throwOnError) {
    const preview = result.errors.slice(0, 5).map((e) => `${e.code}: ${e.message}`).join('; ');
    throw new PackageValidationError(`${label} failed with ${result.errors.length} error(s): ${preview}`, result);
  }
  return result;
}

// Reads one option field defensively: a hostile getter that throws or a
// flip-flop accessor must not penetrate as an uncaught exception or silently
// change the value between the presence check and the comparison.
// Returns { ok: false } when the read itself failed.
function safeReadOption(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function pushOptionReadError(errors, code, message) {
  errors.push({ code, message });
}

function isDetachedBuffer(buffer) {
  try {
    // Accessing byteLength on a detached ArrayBuffer throws in some engines; the
    // detached accessor is feature-detected so older runtimes simply skip this.
    const detached = buffer && buffer.detached;
    if (typeof detached === 'boolean') return detached;
  } catch {
    return true;
  }
  return false;
}

function toBytes(input) {
  try {
    if (input instanceof Uint8Array) {
      return isDetachedBuffer(input.buffer) ? null : input;
    }
    if (ArrayBuffer.isView(input)) {
      if (isDetachedBuffer(input.buffer)) return null;
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]') {
      if (isDetachedBuffer(input)) return null;
      return new Uint8Array(input);
    }
    if (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer) {
      return new Uint8Array(input);
    }
  } catch {
    return null;
  }
  return null;
}

function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function sectionLabel(type) {
  const name = SECTION_NAMES[type];
  return name ? `${name}(${hex32(type)})` : `sectionType ${hex32(type)}`;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Bytes(input) {
  const bytes = typeof input === 'string' ? encodeUtf8(input) : toBytes(input);
  if (!bytes) throw new TypeError('sha256Bytes: expected string, ArrayBuffer, or TypedArray');
  const totalLen = bytes.byteLength;
  const paddedLen = Math.ceil((totalLen + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes, 0);
  padded[totalLen] = 0x80;
  const pv = new DataView(padded.buffer);
  pv.setUint32(paddedLen - 8, Math.floor(totalLen / 0x20000000), false);
  pv.setUint32(paddedLen - 4, (totalLen % 0x20000000) * 8, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = pv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  const state = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) ov.setUint32(i * 4, state[i], false);
  return out;
}

const HEX_CHARS = '0123456789abcdef';

export function sha256Hex(input) {
  const digest = sha256Bytes(input);
  let out = '';
  for (let i = 0; i < digest.length; i += 1) {
    out += HEX_CHARS[digest[i] >>> 4] + HEX_CHARS[digest[i] & 0x0f];
  }
  return out;
}

function pushCapped(list, counterObj, key, entry) {
  counterObj[key] = (counterObj[key] || 0) + 1;
  if (counterObj[key] <= MAX_REPORTED_PER_KIND) list.push(entry);
}

function normalizeSingleFileArgs(arg) {
  if (!arg || typeof arg !== 'object' || ArrayBuffer.isView(arg) || arg instanceof ArrayBuffer) return {};
  return arg;
}

function parseSections(bytes, dv, ctx, report) {
  const { errors, warnings, detail } = report;
  const fileLength = bytes.byteLength;
  if (fileLength < FIXED_HEADER_SIZE) {
    errors.push({
      code: 'HEADER_TOO_SMALL',
      message: `AIR1 byteLength ${fileLength} is smaller than fixed header ${FIXED_HEADER_SIZE}`,
      detail: { byteLength: fileLength, minimum: FIXED_HEADER_SIZE },
    });
    return { header: null, sections: [] };
  }

  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== MAGIC) {
    errors.push({
      code: 'MAGIC_MISMATCH',
      message: `bad magic '${magic}' (expected '${MAGIC}')`,
      detail: { expected: MAGIC, actual: magic, expectedBytes: [0x41, 0x49, 0x52, 0x31] },
    });
  }

  const formatVersion = dv.getUint16(4, true);
  const headerSize = dv.getUint16(6, true);
  const flags = dv.getUint32(8, true);
  const schemaHash = dv.getUint32(12, true);
  const engineHash = dv.getUint32(16, true);
  const fontProfileHash = dv.getUint32(20, true);
  const sectionCount = dv.getUint16(24, true);
  const reserved = dv.getUint16(26, true);

  Object.assign(detail, {
    formatVersion,
    headerSize,
    flags,
    schemaHash,
    schemaHashHex: hex32(schemaHash),
    engineHash,
    fontProfileHash,
    sectionCount,
    byteLength: fileLength,
  });

  if (formatVersion !== ctx.expectedVersion) {
    errors.push({
      code: 'FORMAT_VERSION_UNSUPPORTED',
      message: `unsupported formatVersion ${formatVersion} (expected ${ctx.expectedVersion})`,
      detail: { expected: ctx.expectedVersion, actual: formatVersion },
    });
  }
  if (headerSize % 4 !== 0) {
    errors.push({
      code: 'HEADER_SIZE_MISALIGNED',
      message: `headerSize ${headerSize} is not 4-byte aligned`,
      detail: { headerSize },
    });
  }
  if (headerSize < FIXED_HEADER_SIZE) {
    errors.push({
      code: 'HEADER_SIZE_INVALID',
      message: `headerSize ${headerSize} smaller than fixed header ${FIXED_HEADER_SIZE}`,
      detail: { headerSize },
    });
  }
  if (headerSize > fileLength) {
    errors.push({
      code: 'HEADER_SIZE_OUT_OF_BOUNDS',
      message: `headerSize ${headerSize} exceeds file byteLength ${fileLength}`,
      detail: { headerSize, byteLength: fileLength },
    });
  }
  const neededDirBytes = FIXED_HEADER_SIZE + sectionCount * DIRECTORY_ENTRY_SIZE;
  if (sectionCount > MAX_SECTION_COUNT || neededDirBytes > headerSize) {
    errors.push({
      code: 'SECTION_COUNT_UNREASONABLE',
      message: `sectionCount ${sectionCount} directory (${neededDirBytes} bytes) exceeds headerSize ${headerSize} (max ${MAX_SECTION_COUNT} sections)`,
      detail: { sectionCount, neededDirBytes, headerSize, maxSectionCount: MAX_SECTION_COUNT },
    });
  }
  if (reserved !== 0) {
    errors.push({
      code: 'HEADER_RESERVED_NONZERO',
      message: `header reserved field at offset 26 must be 0, got ${reserved}`,
      detail: { reserved },
    });
  }
  if ((flags & ~CONTAINER_ALLOWED_FLAGS) !== 0) {
    warnings.push(`container flags 0x${flags.toString(16)} contain bits outside known mask 0x${CONTAINER_ALLOWED_FLAGS.toString(16)}`);
  }
  if (fileLength % 4 !== 0) {
    errors.push({
      code: 'FILE_LENGTH_MISALIGNED',
      message: `file byteLength ${fileLength} is not a multiple of 4 (truncated or unaligned AIR1 file)`,
      detail: { byteLength: fileLength },
    });
  }

  const sections = [];
  const dirReadableEnd = Math.min(headerSize, fileLength);
  const parseCount = neededDirBytes <= dirReadableEnd
    ? sectionCount
    : Math.max(0, Math.min(sectionCount, Math.floor((dirReadableEnd - FIXED_HEADER_SIZE) / DIRECTORY_ENTRY_SIZE)));
  if (parseCount < sectionCount && sectionCount <= MAX_SECTION_COUNT) {
    errors.push({
      code: 'DIRECTORY_OUT_OF_BOUNDS',
      message: `section directory entries exceed readable header bounds (sectionCount=${sectionCount}, headerSize=${headerSize}, byteLength=${fileLength})`,
      detail: { sectionCount, parsedEntries: parseCount },
    });
  }

  for (let i = 0; i < parseCount; i += 1) {
    const pos = FIXED_HEADER_SIZE + i * DIRECTORY_ENTRY_SIZE;
    const sectionType = dv.getUint16(pos, true);
    const entryFlags = dv.getUint16(pos + 2, true);
    const elementStride = dv.getUint32(pos + 4, true);
    const elementCount = dv.getUint32(pos + 8, true);
    const byteOffset = dv.getUint32(pos + 12, true);
    const byteLength = dv.getUint32(pos + 16, true);
    const inBounds = byteOffset >= 0 && byteLength >= 0 && byteOffset <= fileLength && byteLength <= fileLength - byteOffset;

    const sec = {
      index: i,
      sectionType,
      flags: entryFlags,
      elementStride,
      elementCount,
      byteOffset,
      byteLength,
      inBounds,
    };
    sections.push(sec);

    if (byteOffset % 4 !== 0) {
      errors.push({
        code: 'SECTION_OFFSET_MISALIGNED',
        sectionType,
        message: `${sectionLabel(sectionType)}[${i}] byteOffset ${byteOffset} is not 4-byte aligned`,
        detail: { sectionIndex: i, byteOffset },
      });
    }
    if (byteOffset < headerSize) {
      errors.push({
        code: 'SECTION_OVERLAPS_HEADER',
        sectionType,
        message: `${sectionLabel(sectionType)}[${i}] byteOffset ${byteOffset} overlaps header/directory (headerSize=${headerSize})`,
        detail: { sectionIndex: i, byteOffset, headerSize },
      });
    }
    if (!inBounds) {
      errors.push({
        code: 'SECTION_OUT_OF_BOUNDS',
        sectionType,
        message: `${sectionLabel(sectionType)}[${i}] byte range [${byteOffset}, ${byteOffset + byteLength}) exceeds file byteLength ${fileLength}`,
        detail: { sectionIndex: i, byteOffset, byteLength, fileByteLength: fileLength },
      });
    }
  }

  const nonEmpty = sections.filter((s) => s.byteLength > 0).slice().sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const prev = nonEmpty[i - 1];
    const cur = nonEmpty[i];
    if (prev.byteOffset + prev.byteLength > cur.byteOffset) {
      errors.push({
        code: 'SECTIONS_OVERLAP',
        sectionType: cur.sectionType,
        message: `sections overlap: ${sectionLabel(prev.sectionType)} ends at ${prev.byteOffset + prev.byteLength} > ${sectionLabel(cur.sectionType)} start ${cur.byteOffset}`,
        detail: {
          previousSectionType: prev.sectionType,
          previousEnd: prev.byteOffset + prev.byteLength,
          currentByteOffset: cur.byteOffset,
        },
      });
    } else if (prev.byteOffset + prev.byteLength < cur.byteOffset) {
      // Gap between consecutive sections: only bytes the container builder
      // emits as alignment padding (0..3, all zero) are legitimate. Anything
      // larger or non-zero is unclaimed content hiding inside the file.
      const gapStart = prev.byteOffset + prev.byteLength;
      const gapEnd = cur.byteOffset;
      // Only scan in-bounds gaps: an out-of-bounds section is already reported
      // as SECTION_OUT_OF_BOUNDS, and reading it would throw through.
      let gapAllZero = true;
      if (prev.inBounds && cur.inBounds) {
        for (let p = gapStart; p < gapEnd; p += 1) {
          if (dv.getUint8(p) !== 0) { gapAllZero = false; break; }
        }
      }
      if (gapEnd - gapStart > 3 || !gapAllZero) {
        errors.push({
          code: 'SECTION_GAP_UNCLAIMED',
          sectionType: cur.sectionType,
          message: `unclaimed ${gapEnd - gapStart}-byte gap [${gapStart}, ${gapEnd}) between ${sectionLabel(prev.sectionType)} and ${sectionLabel(cur.sectionType)} (only 0..3 zero alignment padding bytes are tolerated)`,
          detail: {
            previousSectionType: prev.sectionType,
            previousEnd: gapStart,
            currentByteOffset: gapEnd,
            gapBytes: gapEnd - gapStart,
            gapAllZero,
          },
        });
      }
    }
  }

  if (nonEmpty.length > 0) {
    const lastEnd = nonEmpty.reduce((acc, s) => Math.max(acc, s.byteOffset + s.byteLength), 0);
    detail.payloadEnd = lastEnd;
    if (fileLength > alignUp4(lastEnd)) {
      const trailingBytes = fileLength - lastEnd;
      detail.trailingUnclaimedBytes = trailingBytes;
      errors.push({
        code: 'TRAILING_UNCLAIMED_BYTES',
        message: `${trailingBytes} trailing byte(s) after the last section end ${lastEnd} are not claimed by any section (file byteLength ${fileLength})`,
        detail: { trailingBytes, payloadEnd: lastEnd, byteLength: fileLength },
      });
    }
  }

  return {
    header: { formatVersion, headerSize, flags, schemaHash, engineHash, fontProfileHash, sectionCount, reserved },
    sections,
  };
}

function alignUp4(value) {
  return Math.ceil(value / 4) * 4;
}

function checkKnownSectionLayouts(sections, fileLength, report) {
  const { errors, warnings } = report;
  const byType = new Map();
  const errorCounts = {};

  for (const sec of sections) {
    if (KNOWN_STRICT_TYPES.has(sec.sectionType)) {
      if (byType.has(sec.sectionType)) {
        errors.push({
          code: 'DUPLICATE_SECTION_TYPE',
          sectionType: sec.sectionType,
          message: `duplicate known ${sectionLabel(sec.sectionType)} section (indices ${byType.get(sec.sectionType).index} and ${sec.index})`,
          detail: { firstIndex: byType.get(sec.sectionType).index, duplicateIndex: sec.index },
        });
        continue;
      }
      byType.set(sec.sectionType, sec);
    } else {
      warnings.push(`unknown sectionType ${hex32(sec.sectionType)} ignored (ADR-019 unknown-section forward compatibility)`);
    }
  }

  for (const type of REQUIRED_SECTION_TYPES) {
    if (!byType.has(type)) {
      errors.push({
        code: 'MISSING_REQUIRED_SECTION',
        sectionType: type,
        message: `missing required ${sectionLabel(type)} section`,
        detail: { sectionType: type, name: SECTION_NAMES[type] },
      });
    }
  }

  for (const [typeStr, expectedStride] of Object.entries(SECTION_STRIDES)) {
    const type = Number(typeStr);
    const sec = byType.get(type);
    if (!sec) continue;
    let ok = true;
    if (sec.elementStride !== expectedStride) {
      ok = false;
      errors.push({
        code: 'SECTION_STRIDE_MISMATCH',
        sectionType: type,
        message: `${sectionLabel(type)} elementStride ${sec.elementStride} != expected ${expectedStride}`,
        detail: { expectedStride, actualStride: sec.elementStride },
      });
    }
    if (expectedStride > 0) {
      const expectedBytes = sec.elementCount * expectedStride;
      const diff = sec.byteLength - expectedBytes;
      if (diff !== 0) {
        const tailPadOk = diff > 0 && diff <= 3 && sec.byteLength % 4 === 0 && sec.inBounds
          && isZeroRangeData(sec, expectedBytes, sec.byteLength, report.dv, fileLength);
        if (!tailPadOk) {
          ok = false;
          pushCapped(errors, errorCounts, `len_${type}`, {
            code: 'SECTION_BYTE_LENGTH_MISMATCH',
            sectionType: type,
            message: `${sectionLabel(type)} byteLength ${sec.byteLength} != elementCount(${sec.elementCount}) * elementStride(${expectedStride}) = ${expectedBytes} (only 0..3 trailing zero padding bytes are tolerated)`,
            detail: { elementCount: sec.elementCount, elementStride: sec.elementStride, expectedStride, expectedByteLength: expectedBytes, actualByteLength: sec.byteLength },
          });
        }
      }
    }
    sec.layoutOk = ok && sec.inBounds;
  }

  const stringsSec = byType.get(SEC_STRINGS);
  if (stringsSec) {
    stringsSec.layoutOk = stringsSec.elementStride === 0 && stringsSec.inBounds;
    if (stringsSec.elementStride !== 0) {
      errors.push({
        code: 'SECTION_STRIDE_MISMATCH',
        sectionType: SEC_STRINGS,
        message: `${sectionLabel(SEC_STRINGS)} elementStride must be 0, got ${stringsSec.elementStride}`,
        detail: { expectedStride: 0, actualStride: stringsSec.elementStride },
      });
    }
  }

  return byType;
}

function isZeroRangeData(sec, relStart, relEnd, dv, fileLength) {
  if (relStart < 0 || relEnd < relStart || sec.byteOffset + relEnd > fileLength) return false;
  for (let p = relStart; p < relEnd; p += 1) {
    if (dv.getUint8(sec.byteOffset + p) !== 0) return false;
  }
  return true;
}

function parseStringPool(stringsSec, dv, fileLength, report) {
  const { errors } = report;
  if (!stringsSec || !stringsSec.layoutOk) return null;
  const counter = {};
  const push = (entry) => pushCapped(errors, counter, entry.code, entry);
  if (stringsSec.byteLength < 12) {
    errors.push({
      code: 'STRING_POOL_INVALID',
      sectionType: SEC_STRINGS,
      message: `SEC_STRINGS byteLength ${stringsSec.byteLength} smaller than 12-byte pool header`,
      detail: { byteLength: stringsSec.byteLength },
    });
    return null;
  }
  const base = stringsSec.byteOffset;
  const stringCount = dv.getUint32(base, true);
  const unitCount = dv.getUint32(base + 4, true);
  const reserved = dv.getUint32(base + 8, true);
  if (reserved !== 0) {
    errors.push({
      code: 'STRING_POOL_RESERVED_NONZERO',
      sectionType: SEC_STRINGS,
      message: `SEC_STRINGS pool reserved header field must be 0, got ${reserved}`,
      detail: { reserved },
    });
  }

  const expectedByteLength = 12 + (stringCount + 1) * 4 + unitCount * 2;
  const diff = stringsSec.byteLength - expectedByteLength;
  if (diff < 0 || diff > 3 || (diff > 0 && !isZeroRangeData(stringsSec, expectedByteLength, stringsSec.byteLength, dv, fileLength))) {
    errors.push({
      code: 'STRING_POOL_LENGTH_MISMATCH',
      sectionType: SEC_STRINGS,
      message: `SEC_STRINGS byteLength ${stringsSec.byteLength} inconsistent with stringCount ${stringCount} and unitCount ${unitCount} (expected ${expectedByteLength} bytes, 0..3 zero padding allowed)`,
      detail: { stringCount, unitCount, expectedByteLength, actualByteLength: stringsSec.byteLength },
    });
    return null;
  }

  const offsets = new Uint32Array(stringCount + 1);
  let prev = 0;
  for (let i = 0; i <= stringCount; i += 1) {
    const value = dv.getUint32(base + 12 + i * 4, true);
    offsets[i] = value;
    if (value < prev || value > unitCount || (i === 0 && value !== 0)) {
      push({
        code: 'STRING_POOL_OFFSET_INVALID',
        sectionType: SEC_STRINGS,
        message: `SEC_STRINGS offsets[${i}] = ${value} invalid (prev=${prev}, unitCount=${unitCount})`,
        detail: { index: i, offset: value, prev, unitCount },
      });
    }
    prev = value;
  }
  if (offsets[stringCount] !== unitCount) {
    push({
      code: 'STRING_POOL_OFFSET_INVALID',
      sectionType: SEC_STRINGS,
      message: `SEC_STRINGS trailing offset ${offsets[stringCount]} != unitCount ${unitCount}`,
      detail: { trailingOffset: offsets[stringCount], unitCount },
    });
  }
  if (stringsSec.elementCount !== stringCount) {
    errors.push({
      code: 'STRING_POOL_COUNT_MISMATCH',
      sectionType: SEC_STRINGS,
      message: `SEC_STRINGS elementCount ${stringsSec.elementCount} != pool stringCount ${stringCount}`,
      detail: { elementCount: stringsSec.elementCount, stringCount },
    });
  }

  return { offsets, stringCount, unitCount, valid: true };
}

function checkStatePatches(byType, dv, report) {
  const { errors } = report;
  const dirSec = byType.get(SEC_STATE_PATCH_DIR);
  const opsSec = byType.get(SEC_STATE_PATCH_OPS);
  const metaSec = byType.get(SEC_STATE_META_EXT);
  const counter = {};
  const push = (entry) => pushCapped(errors, counter, entry.code, entry);

  const stateDirCount = dirSec && dirSec.layoutOk ? dirSec.elementCount : null;
  if (stateDirCount !== null && metaSec && metaSec.layoutOk && metaSec.elementCount !== stateDirCount) {
    errors.push({
      code: 'SECTION_COUNT_MISMATCH',
      sectionType: SEC_STATE_META_EXT,
      message: `SEC_STATE_META_EXT elementCount ${metaSec.elementCount} != SEC_STATE_PATCH_DIR elementCount ${stateDirCount}`,
      detail: { expected: stateDirCount, actual: metaSec.elementCount },
    });
  }

  const stateIds = stateDirCount !== null && metaSec && metaSec.layoutOk
    ? new Uint32Array(stateDirCount)
    : null;
  if (stateIds) {
    for (let i = 0; i < stateDirCount; i += 1) {
      const pos = metaSec.byteOffset + i * STATE_META_EXT_STRIDE;
      stateIds[i] = dv.getUint32(pos, true);
      if (dv.getUint32(pos + 4, true) !== 0) {
        push({
          code: 'RESERVED_FIELD_NONZERO',
          sectionType: SEC_STATE_META_EXT,
          message: `SEC_STATE_META_EXT[${i}] reserved field must be 0, got ${dv.getUint32(pos + 4, true)}`,
          detail: { index: i },
        });
      }
    }
  }

  if (stateDirCount !== null) {
    for (let i = 0; i < stateDirCount; i += 1) {
      const pos = dirSec.byteOffset + i * STATE_PATCH_DIR_STRIDE;
      const entryByteOffset = dv.getUint32(pos, true);
      const entryCount = dv.getUint32(pos + 4, true);
      const dirtyClassMask = dv.getUint32(pos + 8, true);
      if (entryByteOffset % 4 !== 0) {
        push({
          code: 'PATCH_OFFSET_MISALIGNED',
          sectionType: SEC_STATE_PATCH_DIR,
          message: `statePatch[${i}] entryByteOffsetInPatchOps ${entryByteOffset} is not 4-byte aligned`,
          detail: { index: i, entryByteOffset, requiredAlignment: 4 },
        });
      }
      if ((dirtyClassMask & ~DIRTY_CLASS_ALL) !== 0) {
        push({
          code: 'PATCH_DIRTY_MASK_INVALID',
          sectionType: SEC_STATE_PATCH_DIR,
          message: `statePatch[${i}] dirtyClassMask 0x${dirtyClassMask.toString(16)} contains unknown bits (allowed L=1/G=2/F=4)`,
          detail: { index: i, dirtyClassMask },
        });
      }
      if (opsSec && opsSec.inBounds && opsSec.layoutOk) {
        const opsLength = opsSec.byteLength;
        const span = entryCount * STATE_PATCH_OP_STRIDE;
        if (entryByteOffset > opsLength || span > opsLength - entryByteOffset) {
          push({
            code: 'PATCH_OPS_OUT_OF_BOUNDS',
            sectionType: SEC_STATE_PATCH_DIR,
            message: `statePatch[${i}] ops byte range [${entryByteOffset}, ${entryByteOffset + span}) exceeds SEC_STATE_PATCH_OPS byteLength ${opsLength}`,
            detail: { index: i, entryByteOffset, entryCount, rangeEnd: entryByteOffset + span, opsByteLength: opsLength },
          });
        } else {
          for (let e = 0; e < entryCount; e += 1) {
            const epos = opsSec.byteOffset + entryByteOffset + e * STATE_PATCH_OP_STRIDE;
            const slotByteOffset = dv.getUint32(epos, true);
            const valueType = dv.getUint32(epos + 4, true);
            const spec = PATCH_VALUE_SPEC[valueType];
            if (!spec) {
              push({
                code: 'PATCH_VALUE_TYPE_INVALID',
                sectionType: SEC_STATE_PATCH_OPS,
                message: `statePatch[${i}] entry[${e}] unsupported valueType ${valueType} (expected 1..6)`,
                detail: { stateIndex: i, entryIndex: e, valueType },
              });
              continue;
            }
            const bpe = TARGET_TYPE_BYTES_LOOKUP[valueType];
            if (slotByteOffset % bpe !== 0) {
              push({
                code: 'PATCH_VALUE_OFFSET_MISALIGNED',
                sectionType: SEC_STATE_PATCH_OPS,
                message: `statePatch[${i}] entry[${e}] slotByteOffsetInPool ${slotByteOffset} is not ${bpe}-byte aligned for ${spec.name}`,
                detail: { stateIndex: i, entryIndex: e, slotByteOffset, alignment: bpe },
              });
            }
            if (slotByteOffset + bpe > MAX_INSTANCE_BLOCK_BYTES) {
              push({
                code: 'PATCH_ENTRY_TARGET_OUT_OF_BOUNDS',
                sectionType: SEC_STATE_PATCH_OPS,
                message: `statePatch[${i}] entry[${e}] slotByteOffsetInPool ${slotByteOffset} exceeds max instance block ${MAX_INSTANCE_BLOCK_BYTES}`,
                detail: { stateIndex: i, entryIndex: e, slotByteOffset },
              });
            }
            if (valueType === 1 && Number.isNaN(dv.getFloat32(epos + 8, true))) {
              push({
                code: 'PATCH_VALUE_INVALID',
                sectionType: SEC_STATE_PATCH_OPS,
                message: `statePatch[${i}] entry[${e}] f32 value must not be NaN`,
                detail: { stateIndex: i, entryIndex: e },
              });
            }
            let highNonZero = false;
            for (let k = bpe; k < 8; k += 1) {
              if (dv.getUint8(epos + 8 + k) !== 0) highNonZero = true;
            }
            if (highNonZero) {
              push({
                code: 'PATCH_RESERVED_NONZERO',
                sectionType: SEC_STATE_PATCH_OPS,
                message: `statePatch[${i}] entry[${e}] reserved high value bytes must be 0`,
                detail: { stateIndex: i, entryIndex: e },
              });
            }
          }
        }
      }
    }
  }

  return { stateDirCount, stateIds, dirSecOk: stateDirCount !== null };
}

function checkSlots(byType, dv, stringInfo, report) {
  const { errors } = report;
  const slotsSec = byType.get(SEC_SLOTS);
  const extSec = byType.get(SEC_SLOT_META_EXT);
  const slotCount = slotsSec && slotsSec.layoutOk ? slotsSec.elementCount : null;
  const counter = {};
  const push = (entry) => pushCapped(errors, counter, entry.code, entry);

  if (slotCount !== null && extSec && extSec.layoutOk && extSec.elementCount !== slotCount) {
    errors.push({
      code: 'SECTION_COUNT_MISMATCH',
      sectionType: SEC_SLOT_META_EXT,
      message: `SEC_SLOT_META_EXT elementCount ${extSec.elementCount} != SEC_SLOTS elementCount ${slotCount}`,
      detail: { expected: slotCount, actual: extSec.elementCount },
    });
  }

  const meta = new Array(slotCount === null ? 0 : slotCount);
  for (let s = 0; slotCount !== null && s < slotCount; s += 1) {
    const sp = slotsSec.byteOffset + s * SLOT_STRIDE;
    const slotKind = dv.getUint32(sp, true);
    const ownerNodeLocalIndex = dv.getUint32(sp + 4, true);
    const byteOffset = dv.getUint32(sp + 8, true);
    const slotFlags = dv.getUint32(sp + 16, true);

    if (slotKind < 1 || slotKind > 5) {
      push({
        code: 'SLOT_KIND_INVALID',
        sectionType: SEC_SLOTS,
        message: `slot[${s}] invalid slotKind ${slotKind} (expected 1..5)`,
        detail: { slotIndex: s, slotKind },
      });
    }
    if ((slotFlags & ~SLOT_ALLOWED_FLAGS) !== 0) {
      push({
        code: 'SLOT_FLAGS_INVALID',
        sectionType: SEC_SLOTS,
        message: `slot[${s}] unknown slotFlags bits 0x${slotFlags.toString(16)}`,
        detail: { slotIndex: s, slotFlags },
      });
    }

    let targetType = null;
    let nameStrIdx = null;
    if (extSec && extSec.layoutOk && extSec.elementCount === slotCount) {
      const ep = extSec.byteOffset + s * SLOT_META_EXT_STRIDE;
      nameStrIdx = dv.getUint32(ep, true);
      targetType = dv.getUint32(ep + 4, true);
      const extFlags = dv.getUint32(ep + 8, true);
      const minBits = dv.getUint32(ep + 12, true);
      const maxBits = dv.getUint32(ep + 16, true);

      if (stringInfo && stringInfo.valid && nameStrIdx >= stringInfo.stringCount) {
        push({
          code: 'STRING_INDEX_OUT_OF_BOUNDS',
          sectionType: SEC_SLOT_META_EXT,
          message: `slot[${s}] nameStrIdx ${nameStrIdx} out of range [0, ${stringInfo.stringCount})`,
          detail: { slotIndex: s, field: 'nameStrIdx', stringIndex: nameStrIdx, stringCount: stringInfo.stringCount },
        });
      }
      if (!(targetType === 1 || targetType === 2 || targetType === 4 || targetType === 5)) {
        push({
          code: 'SLOT_TARGET_TYPE_INVALID',
          sectionType: SEC_SLOT_META_EXT,
          message: `slot[${s}] invalid targetType code ${targetType} (expected 1=f32, 2=u32, 4=u16, 5=u8)`,
          detail: { slotIndex: s, targetType },
        });
        targetType = null;
      }
      if ((extFlags & ~0x03) !== 0) {
        push({
          code: 'SLOT_EXT_FLAGS_INVALID',
          sectionType: SEC_SLOT_META_EXT,
          message: `slot[${s}] unknown extFlags 0x${extFlags.toString(16)}`,
          detail: { slotIndex: s, extFlags },
        });
      }
      const min = (extFlags & 1) !== 0 ? f32FromBits(minBits) : null;
      const max = (extFlags & 2) !== 0 ? f32FromBits(maxBits) : null;
      if ((min !== null && Number.isNaN(min)) || (max !== null && Number.isNaN(max)) || (min !== null && max !== null && min > max)) {
        push({
          code: 'SLOT_MIN_MAX_INVALID',
          sectionType: SEC_SLOT_META_EXT,
          message: `slot[${s}] min/max bounds invalid (min=${String(min)}, max=${String(max)})`,
          detail: { slotIndex: s, min, max },
        });
      }
    }

    if (targetType !== null) {
      const bpe = TARGET_TYPE_BYTES_LOOKUP[targetType];
      if (byteOffset % bpe !== 0) {
        push({
          code: 'SLOT_OFFSET_MISALIGNED',
          sectionType: SEC_SLOTS,
          message: `slot[${s}] fieldByteOffsetInInstanceBlock ${byteOffset} is not ${bpe}-byte aligned for targetType ${targetType}`,
          detail: { slotIndex: s, byteOffset, alignment: bpe },
        });
      }
      if (byteOffset + bpe > MAX_INSTANCE_BLOCK_BYTES) {
        push({
          code: 'SLOT_FIELD_OFFSET_OUT_OF_BOUNDS',
          sectionType: SEC_SLOTS,
          message: `slot[${s}] fieldByteOffsetInInstanceBlock ${byteOffset} exceeds max instance block ${MAX_INSTANCE_BLOCK_BYTES}`,
          detail: { slotIndex: s, byteOffset },
        });
      }
    }

    meta[s] = { slotKind, ownerNodeLocalIndex, byteOffset, targetType, nameStrIdx, targetPoolKey: targetType ? VALUE_TYPE_POOL_KEY[targetType] : null };
  }

  return { slotCount, meta };
}

const f32Scratch = new DataView(new ArrayBuffer(4));

function f32FromBits(bits) {
  f32Scratch.setUint32(0, bits >>> 0, true);
  return f32Scratch.getFloat32(0, true);
}

function stringTextKey(stringInfo, dv, stringsSec, idx) {
  if (!stringInfo || !stringsSec || !stringInfo.offsets || idx < 0 || idx >= stringInfo.stringCount) return null;
  const start = stringInfo.offsets[idx];
  const end = stringInfo.offsets[idx + 1];
  if (start === undefined || end === undefined || end < start || end > stringInfo.unitCount) return null;
  const unitsBase = stringsSec.byteOffset + 12 + (stringInfo.stringCount + 1) * 4;
  const parts = [];
  for (let u = start; u < end; u += 8192) {
    const chunkEnd = Math.min(end, u + 8192);
    const chunk = [];
    for (let p = u; p < chunkEnd; p += 1) chunk.push(dv.getUint16(unitsBase + p * 2, true));
    parts.push(String.fromCharCode.apply(null, chunk));
  }
  return parts.join('');
}

function checkTemplatesAndNodes(byType, dv, stringInfo, slotInfo, patchInfo, fileLength, report, options) {
  const stringsSecForNames = byType.get(SEC_STRINGS);
  const { errors } = report;
  const tplSec = byType.get(SEC_TEMPLATES);
  const tplExtSec = byType.get(SEC_TEMPLATE_EXT);
  const nodesSec = byType.get(SEC_NODES);
  const drawSec = byType.get(SEC_DRAW_PLAN);
  const counter = {};
  const push = (entry) => pushCapped(errors, counter, entry.code, entry);

  const templateCount = tplSec && tplSec.layoutOk ? tplSec.elementCount : null;
  const tplExtOk = tplExtSec && tplExtSec.layoutOk && tplExtSec.elementCount === templateCount;
  if (templateCount !== null && tplExtSec && tplExtSec.layoutOk && !tplExtOk) {
    errors.push({
      code: 'SECTION_COUNT_MISMATCH',
      sectionType: SEC_TEMPLATE_EXT,
      message: `SEC_TEMPLATE_EXT elementCount ${tplExtSec.elementCount} != SEC_TEMPLATES elementCount ${templateCount}`,
      detail: { expected: templateCount, actual: tplExtSec.elementCount },
    });
  }

  const poolLenOf = (t) => {
    const s = byType.get(t);
    return s && s.inBounds && s.layoutOk ? s.byteLength : 0;
  };
  const poolByteLength = {
    f32: poolLenOf(SEC_STYLE_POOL_F32),
    u32: poolLenOf(SEC_STYLE_POOL_U32),
    u16: poolLenOf(SEC_STYLE_POOL_U16),
    u8: poolLenOf(SEC_STYLE_POOL_U8),
  };

  const totalNodes = nodesSec && nodesSec.layoutOk ? nodesSec.elementCount : null;
  const totalSlots = slotInfo.slotCount;
  const stateDirCount = patchInfo.stateDirCount;

  const templateKeys = [];
  const templateIds = [];
  const seenTemplateKeys = new Map();
  const seenTemplateIds = new Map();
  const variantEdges = new Array(templateCount === null ? 0 : templateCount).fill(U32_NONE);
  const ownedNodeRanges = [];
  const ownedSlotRanges = [];
  const ownedPatchRanges = [];
  const templates = [];
  let syntheticByFlag = false;

  for (let t = 0; templateCount !== null && t < templateCount; t += 1) {
    const tp = tplSec.byteOffset + t * TEMPLATE_STRIDE;
    const templateSourceStrIdx = dv.getUint32(tp, true);
    const variantKeyStrIdx = dv.getUint32(tp + 4, true);
    const variantOfTemplateId = dv.getUint32(tp + 8, true);
    const nodeCount = dv.getUint32(tp + 12, true);
    const firstNodeIndex = dv.getUint32(tp + 16, true);
    const slotCountT = dv.getUint32(tp + 20, true);
    const firstSlotIndex = dv.getUint32(tp + 24, true);
    const flags = dv.getUint32(tp + 28, true);

    if ((flags & TEMPLATE_FLAG_SYNTHETIC_SLOTS) !== 0) syntheticByFlag = true;

    if (stringInfo && stringInfo.valid) {
      if (templateSourceStrIdx >= stringInfo.stringCount) {
        push({
          code: 'STRING_INDEX_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] templateSourceStrIdx ${templateSourceStrIdx} out of range [0, ${stringInfo.stringCount})`,
          detail: { templateIndex: t, field: 'templateSourceStrIdx', stringIndex: templateSourceStrIdx, stringCount: stringInfo.stringCount },
        });
      }
      if (variantKeyStrIdx !== U32_NONE && variantKeyStrIdx >= stringInfo.stringCount) {
        push({
          code: 'STRING_INDEX_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] variantKeyStrIdx ${variantKeyStrIdx} out of range [0, ${stringInfo.stringCount})`,
          detail: { templateIndex: t, field: 'variantKeyStrIdx', stringIndex: variantKeyStrIdx, stringCount: stringInfo.stringCount },
        });
      }
    }

    if (templateCount !== null && t < variantEdges.length) variantEdges[t] = variantOfTemplateId;
    if (variantOfTemplateId !== U32_NONE) {
      if (variantOfTemplateId >= templateCount) {
        push({
          code: 'VARIANT_TEMPLATE_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] variantOfTemplateId ${variantOfTemplateId} out of range [0, ${templateCount})`,
          detail: { templateIndex: t, variantOfTemplateId },
        });
      } else if (variantOfTemplateId === t) {
        push({
          code: 'VARIANT_SELF_REFERENCE',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] variantOfTemplateId references itself (cycle in variant chain)`,
          detail: { templateIndex: t, variantOfTemplateId },
        });
      }
    }

    if (totalSlots !== null) {
      if (firstSlotIndex > totalSlots || slotCountT > totalSlots - firstSlotIndex) {
        push({
          code: 'TEMPLATE_RANGE_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] slot range [${firstSlotIndex}, ${firstSlotIndex + slotCountT}) out of bounds of slotCount ${totalSlots}`,
          detail: { templateIndex: t, firstSlotIndex, slotCount: slotCountT, totalSlots },
        });
      }
    }

    if (totalNodes !== null) {
      if (firstNodeIndex > totalNodes || nodeCount > totalNodes - firstNodeIndex) {
        push({
          code: 'TEMPLATE_RANGE_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATES,
          message: `template[${t}] node range [${firstNodeIndex}, ${firstNodeIndex + nodeCount}) out of bounds of SEC_NODES elementCount ${totalNodes}`,
          detail: { templateIndex: t, firstNodeIndex, nodeCount, totalNodes },
        });
      }
    } else if (nodeCount > 0 && firstNodeIndex !== 0) {
      push({
        code: 'TEMPLATE_RANGE_OUT_OF_BOUNDS',
        sectionType: SEC_TEMPLATES,
        message: `template[${t}] has non-zero firstNodeIndex ${firstNodeIndex} without SEC_NODES section`,
        detail: { templateIndex: t, firstNodeIndex, nodeCount },
      });
    }

    let templateKeyU32 = null;
    let templateId = null;
    let statePatchStart = 0;
    let statePatchCount = 0;
    const blockRanges = { f32: [0, 0], u32: [0, 0], u16: [0, 0], u8: [0, 0] };

    if (tplExtOk) {
      const ep = tplExtSec.byteOffset + t * TEMPLATE_EXT_STRIDE;
      templateKeyU32 = dv.getUint32(ep, true);
      templateId = dv.getUint32(ep + 4, true);
      statePatchStart = dv.getUint32(ep + 8, true);
      statePatchCount = dv.getUint32(ep + 12, true);
      blockRanges.f32 = [dv.getUint32(ep + 16, true), dv.getUint32(ep + 20, true)];
      blockRanges.u32 = [dv.getUint32(ep + 24, true), dv.getUint32(ep + 28, true)];
      blockRanges.u16 = [dv.getUint32(ep + 32, true), dv.getUint32(ep + 36, true)];
      blockRanges.u8 = [dv.getUint32(ep + 40, true), dv.getUint32(ep + 44, true)];

      if (templateKeyU32 === 0) {
        errors.push({
          code: 'TEMPLATE_KEY_ZERO',
          sectionType: SEC_TEMPLATE_EXT,
          message: `template[${t}] templateKeyU32 must be non-zero, got 0`,
          detail: { templateIndex: t, templateKeyU32 },
        });
      } else if (seenTemplateKeys.has(templateKeyU32)) {
        if (!options.allowDuplicateTemplateKeys) {
          errors.push({
            code: 'TEMPLATE_KEY_DUPLICATE',
            sectionType: SEC_TEMPLATE_EXT,
            message: `duplicate templateKeyU32 ${hex32(templateKeyU32)} at template[${seenTemplateKeys.get(templateKeyU32)}] and template[${t}] within the same package`,
            detail: { templateKeyU32, firstTemplateIndex: seenTemplateKeys.get(templateKeyU32), duplicateTemplateIndex: t },
          });
        }
      } else {
        seenTemplateKeys.set(templateKeyU32, t);
      }
      if (seenTemplateIds.has(templateId)) {
        if (!options.allowDuplicateTemplateIds) {
          errors.push({
            code: 'TEMPLATE_ID_DUPLICATE',
            sectionType: SEC_TEMPLATE_EXT,
            message: `duplicate templateId ${templateId} at template[${seenTemplateIds.get(templateId)}] and template[${t}] within the same package`,
            detail: { templateId, firstTemplateIndex: seenTemplateIds.get(templateId), duplicateTemplateIndex: t },
          });
        }
      } else {
        seenTemplateIds.set(templateId, t);
      }
      templateKeys.push(templateKeyU32);
      templateIds.push(templateId);

      if (stateDirCount !== null && (statePatchStart > stateDirCount || statePatchCount > stateDirCount - statePatchStart)) {
        push({
          code: 'TEMPLATE_RANGE_OUT_OF_BOUNDS',
          sectionType: SEC_TEMPLATE_EXT,
          message: `template[${t}] statePatch range [${statePatchStart}, ${statePatchStart + statePatchCount}) out of bounds of statePatchCount ${stateDirCount}`,
          detail: { templateIndex: t, statePatchStart, statePatchCount, stateDirCount },
        });
      }

      for (const [key, bpe] of [['f32', 4], ['u32', 4], ['u16', 2], ['u8', 1]]) {
        const [off, len] = blockRanges[key];
        if (off % bpe !== 0 || len % bpe !== 0) {
          push({
            code: 'TEMPLATE_BLOCK_MISALIGNED',
            sectionType: SEC_TEMPLATE_EXT,
            message: `template[${t}] default ${key} block offset ${off}/length ${len} not ${bpe}-byte aligned`,
            detail: { templateIndex: t, pool: key, byteOffset: off, byteLength: len, alignment: bpe },
          });
        }
        const limit = poolByteLength[key];
        if (off > limit || len > limit - off) {
          push({
            code: 'TEMPLATE_BLOCK_OUT_OF_BOUNDS',
            sectionType: SEC_TEMPLATE_EXT,
            message: `template[${t}] default ${key} block [${off}, ${off + len}) out of bounds of pool byteLength ${limit}`,
            detail: { templateIndex: t, pool: key, byteOffset: off, byteLength: len, poolByteLength: limit },
          });
        }
      }
    }

    templates.push({
      templateIndex: t,
      templateKeyU32,
      templateId,
      nodeCount,
      firstNodeIndex,
      slotCount: slotCountT,
      firstSlotIndex,
      statePatchStart,
      statePatchCount,
      flags,
      syntheticSlotOffsets: (flags & TEMPLATE_FLAG_SYNTHETIC_SLOTS) !== 0,
      blockRanges,
    });
    if (totalNodes !== null && nodeCount > 0 && firstNodeIndex <= totalNodes && nodeCount <= totalNodes - firstNodeIndex) {
      ownedNodeRanges.push({ start: firstNodeIndex, end: firstNodeIndex + nodeCount, templateIndex: t, kind: 'node' });
    }
    if (totalSlots !== null && slotCountT > 0 && firstSlotIndex <= totalSlots && slotCountT <= totalSlots - firstSlotIndex) {
      ownedSlotRanges.push({ start: firstSlotIndex, end: firstSlotIndex + slotCountT, templateIndex: t, kind: 'slot' });
    }
    if (tplExtOk && stateDirCount !== null && statePatchCount > 0 && statePatchStart <= stateDirCount && statePatchCount <= stateDirCount - statePatchStart) {
      ownedPatchRanges.push({ start: statePatchStart, end: statePatchStart + statePatchCount, templateIndex: t, kind: 'statePatch' });
    }

    // Per-template slot owner bounds, slot/patch instance block bounds, stateId uniqueness.
    if (slotInfo.meta.length > 0 && firstSlotIndex <= (totalSlots ?? 0) && slotCountT <= (totalSlots ?? 0) - firstSlotIndex) {
      const effectiveLimit = (key) => (blockRanges[key][1] > 0 ? blockRanges[key][1] : poolByteLength[key]);
      const seenSlotNames = new Map();
      const claimedCells = [];
      for (let i = 0; i < slotCountT; i += 1) {
        const s = firstSlotIndex + i;
        const sm = slotInfo.meta[s];
        if (!sm) continue;
        const nameStrIdx = sm.nameStrIdx;
        if (nameStrIdx !== null && nameStrIdx !== undefined && !(stringInfo && stringInfo.valid && nameStrIdx >= stringInfo.stringCount)) {
          const nameText = stringTextKey(stringInfo, dv, stringsSecForNames, nameStrIdx);
          const nameKey = nameText !== null ? `t:${nameText}` : `i:${nameStrIdx}`;
          if (seenSlotNames.has(nameKey)) {
            push({
              code: 'SLOT_NAME_DUPLICATE',
              sectionType: SEC_SLOT_META_EXT,
              message: `template[${t}] duplicate slot name '${nameText !== null ? nameText : nameStrIdx}' at slot[${seenSlotNames.get(nameKey)}] and slot[${s}]`,
              detail: { templateIndex: t, slotIndex: s, firstSlotIndex: seenSlotNames.get(nameKey), nameStrIdx, nameText },
            });
          } else {
            seenSlotNames.set(nameKey, s);
          }
        }
        if (sm.targetType !== null && sm.targetPoolKey) {
          const cellBpe = TARGET_TYPE_BYTES_LOOKUP[sm.targetType];
          if (cellBpe) {
            for (const cell of claimedCells) {
              if (cell.poolKey === sm.targetPoolKey && sm.byteOffset < cell.end && cell.start < sm.byteOffset + cellBpe) {
                push({
                  code: 'SLOT_TARGET_OVERLAP',
                  sectionType: SEC_SLOTS,
                  message: `template[${t}] slot[${s}] target cell [${sm.byteOffset}, ${sm.byteOffset + cellBpe}) overlaps slot[${cell.slotIndex}] in ${sm.targetPoolKey} pool`,
                  detail: { templateIndex: t, slotIndex: s, firstSlotIndex: cell.slotIndex, byteOffset: sm.byteOffset, poolKey: sm.targetPoolKey },
                });
                break;
              }
            }
            claimedCells.push({ poolKey: sm.targetPoolKey, start: sm.byteOffset, end: sm.byteOffset + cellBpe, slotIndex: s });
          }
        }
        if (nodeCount > 0 && sm.ownerNodeLocalIndex >= nodeCount) {
          push({
            code: 'SLOT_OWNER_NODE_OUT_OF_BOUNDS',
            sectionType: SEC_SLOTS,
            message: `template[${t}] slot[${s}] ownerNodeLocalIndex (ownerNodeIndex) ${sm.ownerNodeLocalIndex} out of range [0, ${nodeCount})`,
            detail: { templateIndex: t, slotIndex: s, ownerNodeLocalIndex: sm.ownerNodeLocalIndex, nodeCount },
          });
        }
        if (tplExtOk && sm.targetPoolKey) {
          const limit = effectiveLimit(sm.targetPoolKey);
          const bpe = TARGET_TYPE_BYTES_LOOKUP[sm.targetType];
          if (sm.byteOffset > limit || bpe > limit - sm.byteOffset) {
            push({
              code: 'SLOT_FIELD_OFFSET_OUT_OF_BOUNDS',
              sectionType: SEC_SLOTS,
              message: `template[${t}] slot[${s}] byteOffset ${sm.byteOffset} (+${bpe}B) out of bounds of ${sm.targetPoolKey} instance block byteLength ${limit}`,
              detail: { templateIndex: t, slotIndex: s, byteOffset: sm.byteOffset, pool: sm.targetPoolKey, limit },
            });
          }
        }
      }
    }

    if (stateDirCount !== null && patchInfo.dirSecOk && statePatchStart <= stateDirCount && statePatchCount <= stateDirCount - statePatchStart) {
      const seenStateIds = new Set();
      const dirSec = byType.get(SEC_STATE_PATCH_DIR);
      const opsSec = byType.get(SEC_STATE_PATCH_OPS);
      const effectiveLimit = (key) => (blockRanges[key][1] > 0 ? blockRanges[key][1] : poolByteLength[key]);
      for (let s = 0; s < statePatchCount; s += 1) {
        const dirIndex = statePatchStart + s;
        if (patchInfo.stateIds) {
          const stateId = patchInfo.stateIds[dirIndex];
          if (seenStateIds.has(stateId)) {
            push({
              code: 'DUPLICATE_STATE_ID',
              sectionType: SEC_STATE_META_EXT,
              message: `template[${t}] duplicate stateId ${stateId} in statePatch range`,
              detail: { templateIndex: t, stateId },
            });
          }
          seenStateIds.add(stateId);
        }
        if (dirSec && dirSec.layoutOk && opsSec && opsSec.layoutOk && opsSec.inBounds && tplExtOk) {
          const dp = dirSec.byteOffset + dirIndex * STATE_PATCH_DIR_STRIDE;
          const entryByteOffset = dv.getUint32(dp, true);
          const entryCount = dv.getUint32(dp + 4, true);
          const span = entryCount * STATE_PATCH_OP_STRIDE;
          if (entryByteOffset <= opsSec.byteLength && span <= opsSec.byteLength - entryByteOffset) {
            for (let e = 0; e < entryCount; e += 1) {
              const epos = opsSec.byteOffset + entryByteOffset + e * STATE_PATCH_OP_STRIDE;
              const off = dv.getUint32(epos, true);
              const vt = dv.getUint32(epos + 4, true);
              const pk = VALUE_TYPE_POOL_KEY[vt];
              const bpe = TARGET_TYPE_BYTES_LOOKUP[vt];
              if (pk && bpe && (off > effectiveLimit(pk) || bpe > effectiveLimit(pk) - off)) {
                push({
                  code: 'PATCH_ENTRY_TARGET_OUT_OF_BOUNDS',
                  sectionType: SEC_STATE_PATCH_OPS,
                  message: `template[${t}] statePatch[${dirIndex}] entry[${e}] byteOffset ${off} (+${bpe}B) out of bounds of ${pk} instance block byteLength ${effectiveLimit(pk)}`,
                  detail: { templateIndex: t, stateIndex: dirIndex, entryIndex: e, byteOffset: off, pool: pk },
                });
              }
            }
          }
        }
      }
    }
  }

  for (const ranges of [ownedNodeRanges, ownedSlotRanges, ownedPatchRanges]) {
    const sorted = ranges.slice().sort((a, b) => (a.start - b.start) || (a.end - b.end));
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (cur.start < prev.end) {
        push({
          code: 'TEMPLATE_RANGE_OVERLAP',
          sectionType: cur.kind === 'node' ? SEC_NODES : cur.kind === 'slot' ? SEC_SLOTS : SEC_TEMPLATE_EXT,
          message: `template[${cur.templateIndex}] ${cur.kind} range [${cur.start}, ${cur.end}) overlaps template[${prev.templateIndex}] range [${prev.start}, ${prev.end})`,
          detail: { kind: cur.kind, templateIndex: cur.templateIndex, firstTemplateIndex: prev.templateIndex, start: cur.start, end: cur.end, firstStart: prev.start, firstEnd: prev.end },
        });
      }
    }
  }

  if (templateCount !== null && templateCount > 0) {
    const state = new Uint8Array(templateCount);
    for (let start = 0; start < templateCount; start += 1) {
      if (state[start] !== 0) continue;
      const path = [];
      let cur = start;
      while (cur !== U32_NONE && cur < templateCount && state[cur] === 0) {
        state[cur] = 1;
        path.push(cur);
        const next = variantEdges[cur];
        cur = next === U32_NONE || next >= templateCount ? U32_NONE : next;
      }
      if (cur !== U32_NONE && cur < templateCount && state[cur] === 1) {
        const cycleAt = path.indexOf(cur);
        if (cycleAt >= 0) {
          const cycleNodes = path.slice(cycleAt);
          // Single-node self-loops are already reported as VARIANT_SELF_REFERENCE above.
          if (cycleNodes.length > 1) {
            push({
              code: 'VARIANT_CYCLE',
              sectionType: SEC_TEMPLATES,
              message: `variant chain cycle detected among templates [${cycleNodes.join(', ')}]`,
              detail: { cycleTemplateIndices: cycleNodes },
            });
          }
        }
      }
      for (const node of path) state[node] = 2;
    }
  }

  checkNodesAndDrawPlan(dv, stringInfo, slotInfo, nodesSec, drawSec, templates, totalNodes, totalSlots, report, push);
  return { templates, templateKeys, templateIds, syntheticByFlag };
}

function checkNodesAndDrawPlan(dv, stringInfo, slotInfo, nodesSec, drawSec, templates, totalNodes, totalSlots, report, push) {
  void report;

  if (totalNodes !== null) {
    // Global string index checks on all SEC_NODES rows (tagStrIdx, staticClassListStrIdx).
    for (let g = 0; g < totalNodes; g += 1) {
      const gp = nodesSec.byteOffset + g * NODE_STRIDE;
      const tagStrIdx = dv.getUint32(gp + 4, true);
      const classStrIdx = dv.getUint32(gp + 8, true);
      if (stringInfo && stringInfo.valid) {
        if (tagStrIdx >= stringInfo.stringCount) {
          push({
            code: 'STRING_INDEX_OUT_OF_BOUNDS',
            sectionType: SEC_NODES,
            message: `node[${g}] tagStrIdx ${tagStrIdx} out of range [0, ${stringInfo.stringCount})`,
            detail: { nodeIndex: g, field: 'tagStrIdx', stringIndex: tagStrIdx, stringCount: stringInfo.stringCount },
          });
        }
        if (classStrIdx >= stringInfo.stringCount) {
          push({
            code: 'STRING_INDEX_OUT_OF_BOUNDS',
            sectionType: SEC_NODES,
            message: `node[${g}] staticClassListStrIdx ${classStrIdx} out of range [0, ${stringInfo.stringCount})`,
            detail: { nodeIndex: g, field: 'staticClassListStrIdx', stringIndex: classStrIdx, stringCount: stringInfo.stringCount },
          });
        }
      }
    }

    for (const tpl of templates) {
      const { templateIndex: t, firstNodeIndex, nodeCount, slotCount: slotCountT } = tpl;
      if (firstNodeIndex > totalNodes || nodeCount > totalNodes - firstNodeIndex) continue;

      const parents = new Uint32Array(nodeCount);
      for (let n = 0; n < nodeCount; n += 1) {
        const np = nodesSec.byteOffset + (firstNodeIndex + n) * NODE_STRIDE;
        const parentLocal = dv.getUint32(np, true);
        const childStartIndex = dv.getUint32(np + 12, true);
        const childCount = dv.getUint32(np + 16, true);
        const firstSlotLocalIdx = dv.getUint32(np + 20, true);
        const slotLocalCount = dv.getUint32(np + 24, true);
        parents[n] = parentLocal;

        if (parentLocal !== U32_NONE) {
          if (parentLocal >= nodeCount) {
            push({
              code: 'NODE_PARENT_OUT_OF_BOUNDS',
              sectionType: SEC_NODES,
              message: `template[${t}] node[${n}] parentLocalIndex ${parentLocal} out of range [0, ${nodeCount})`,
              detail: { templateIndex: t, nodeLocalIndex: n, globalNodeIndex: firstNodeIndex + n, parentLocalIndex: parentLocal, nodeCount },
            });
          } else if (parentLocal === n) {
            push({
              code: 'NODE_SELF_PARENT',
              sectionType: SEC_NODES,
              message: `template[${t}] node[${n}] self-parent / cycle: parentLocalIndex ${parentLocal} equals its own local index`,
              detail: { templateIndex: t, nodeLocalIndex: n, globalNodeIndex: firstNodeIndex + n, parentLocalIndex: parentLocal },
            });
          }
        }
        if (childStartIndex > nodeCount || childCount > nodeCount - childStartIndex) {
          push({
            code: 'NODE_CHILD_RANGE_OUT_OF_BOUNDS',
            sectionType: SEC_NODES,
            message: `template[${t}] node[${n}] child range [${childStartIndex}, ${childStartIndex + childCount}) out of bounds of nodeCount ${nodeCount}`,
            detail: { templateIndex: t, nodeLocalIndex: n, childStartIndex, childCount, nodeCount },
          });
        }
        if (firstSlotLocalIdx > slotCountT || slotLocalCount > slotCountT - firstSlotLocalIdx) {
          push({
            code: 'NODE_SLOT_RANGE_OUT_OF_BOUNDS',
            sectionType: SEC_NODES,
            message: `template[${t}] node[${n}] local slot range [${firstSlotLocalIdx}, ${firstSlotLocalIdx + slotLocalCount}) out of bounds of template slotCount ${slotCountT}`,
            detail: { templateIndex: t, nodeLocalIndex: n, firstSlotLocalIdx, slotLocalCount, slotCount: slotCountT },
          });
        }
      }

      detectNodeCyclesIterative(parents, t, push);
    }
  }

  if (drawSec && drawSec.layoutOk && slotInfo.slotCount !== null) {
    const totalSlotsGlobal = slotInfo.slotCount;
    for (let i = 0; i < drawSec.elementCount; i += 1) {
      const owner = dv.getUint32(drawSec.byteOffset + i * DRAW_PLAN_STRIDE, true);
      if (owner >= totalSlotsGlobal) {
        push({
          code: 'DRAW_PLAN_OWNER_SLOT_OUT_OF_BOUNDS',
          sectionType: SEC_DRAW_PLAN,
          message: `drawPlan[${i}] ownerSlotLocalIdx ${owner} out of range [0, ${totalSlotsGlobal})`,
          detail: { drawIndex: i, ownerSlotLocalIdx: owner, slotCount: totalSlotsGlobal },
        });
      }
    }
  }
}

// Iterative three-color DFS over parent pointers (0=white, 1=gray, 2=black).
// Self-loops are reported by NODE_SELF_PARENT above; here we catch multi-node cycles.
function detectNodeCyclesIterative(parents, templateIndex, push) {
  const n = parents.length;
  const color = new Uint8Array(n);
  const path = [];
  const reported = new Set();

  for (let start = 0; start < n; start += 1) {
    if (color[start] !== 0) continue;
    let cur = start;
    path.length = 0;
    while (cur !== U32_NONE && cur < n && color[cur] === 0) {
      color[cur] = 1;
      path.push(cur);
      const p = parents[cur];
      cur = p === U32_NONE || p >= n ? U32_NONE : p;
    }
    if (cur !== U32_NONE && cur < n && color[cur] === 1) {
      const cycleNodes = path.slice(path.indexOf(cur));
      const cycleKey = cycleNodes.slice().sort((a, b) => a - b).join(',');
      if (!reported.has(cycleKey)) {
        reported.add(cycleKey);
        push({
          code: 'NODE_CYCLE',
          sectionType: SEC_NODES,
          message: `template[${templateIndex}] node parent cycle detected among local indices [${cycleNodes.join(', ')}]`,
          detail: { templateIndex, cycleLocalIndices: cycleNodes },
        });
      }
    }
    for (let i = 0; i < path.length; i += 1) color[path[i]] = 2;
  }
}

export function validateAir1Bytes(bytesInput, expectedManifestEntryOrOptions = undefined) {
  const arg = normalizeSingleFileArgs(expectedManifestEntryOrOptions);
  const options = arg;
  const errors = [];
  const warnings = [];
  const detail = {};
  const report = { errors, warnings, detail, dv: null };
  const result = { ok: false, errors, warnings, info: detail };

  // Snapshot every option field exactly once, behind safe reads. A throwing
  // accessor is reported as OPTIONS_UNREADABLE and never penetrates; a
  // flip-flop accessor can no longer change the compared value mid-call.
  const optThrow = safeReadOption(options, 'throwOnError');
  if (!optThrow.ok) pushOptionReadError(errors, 'OPTIONS_UNREADABLE', 'validateAir1Bytes: options.throwOnError accessor threw while reading');
  const throwOnError = optThrow.ok && optThrow.value === true;
  const optExpectedVersion = safeReadOption(options, 'expectedVersion');
  const optFormatVersion = safeReadOption(options, 'formatVersion');
  const optExpectedSchema = safeReadOption(options, 'expectedSchemaHash');
  const optSchemaHash = safeReadOption(options, 'schemaHash');
  const optExpected = safeReadOption(options, 'expected');
  const optExpectedEngine = safeReadOption(options, 'expectedEngineHash');
  const optEngineHash = safeReadOption(options, 'engineHash');
  const optExpectedFont = safeReadOption(options, 'expectedFontProfileHash');
  const optFontHash = safeReadOption(options, 'fontProfileHash');
  const optSynthetic = safeReadOption(options, 'syntheticSlotOffsets');
  const optAllowDupKeys = safeReadOption(options, 'allowDuplicateTemplateKeys');
  const optAllowDupIds = safeReadOption(options, 'allowDuplicateTemplateIds');
  const unreadableKeys = [
    ['expectedVersion', optExpectedVersion], ['formatVersion', optFormatVersion],
    ['expectedSchemaHash', optExpectedSchema], ['schemaHash', optSchemaHash],
    ['expected', optExpected], ['expectedEngineHash', optExpectedEngine],
    ['engineHash', optEngineHash], ['expectedFontProfileHash', optExpectedFont],
    ['fontProfileHash', optFontHash], ['syntheticSlotOffsets', optSynthetic],
    ['allowDuplicateTemplateKeys', optAllowDupKeys], ['allowDuplicateTemplateIds', optAllowDupIds],
  ].filter(([, snap]) => !snap.ok).map(([key]) => key);
  if (unreadableKeys.length > 0) {
    pushOptionReadError(errors, 'OPTIONS_UNREADABLE', `validateAir1Bytes: option accessor(s) threw while reading: ${unreadableKeys.join(', ')}`);
  }
  const readFailed = (snap) => !snap.ok;
  const nestedExpected = optExpected.ok && optExpected.value && typeof optExpected.value === 'object' ? optExpected.value : null;
  const nestedSchema = nestedExpected ? safeReadOption(nestedExpected, 'schemaHash') : { ok: true, value: undefined };
  const nestedEngine = nestedExpected ? safeReadOption(nestedExpected, 'engineHash') : { ok: true, value: undefined };
  const nestedFont = nestedExpected ? safeReadOption(nestedExpected, 'fontProfileHash') : { ok: true, value: undefined };
  if (!nestedSchema.ok || !nestedEngine.ok || !nestedFont.ok) {
    pushOptionReadError(errors, 'OPTIONS_UNREADABLE', 'validateAir1Bytes: options.expected accessor threw while reading');
  }

  const bytes = toBytes(bytesInput);
  if (!bytes) {
    errors.push({
      code: 'INVALID_INPUT',
      message: `validateAir1Bytes: expected ArrayBuffer or TypedArray, got ${bytesInput === null ? 'null' : typeof bytesInput}`,
    });
    return finishResult(result, throwOnError, 'validateAir1Bytes');
  }

  const expectedVersion = !readFailed(optExpectedVersion) && optExpectedVersion.value !== undefined
    ? optExpectedVersion.value
    : (!readFailed(optFormatVersion) && optFormatVersion.value !== undefined ? optFormatVersion.value : FORMAT_VERSION);
  const explicitSchema = !readFailed(optExpectedSchema) && optExpectedSchema.value !== undefined
    ? optExpectedSchema.value
    : (nestedSchema.ok && nestedSchema.value !== undefined ? nestedSchema.value : (!readFailed(optSchemaHash) ? optSchemaHash.value : undefined));
  const expectedSchemaHash = explicitSchema === undefined ? EXPECTED_SCHEMA_HASH : explicitSchema;
  const expectedEngineHash = !readFailed(optExpectedEngine) && optExpectedEngine.value !== undefined
    ? optExpectedEngine.value
    : (nestedEngine.ok && nestedEngine.value !== undefined ? nestedEngine.value : (!readFailed(optEngineHash) ? optEngineHash.value : undefined));
  const expectedFontProfileHash = !readFailed(optExpectedFont) && optExpectedFont.value !== undefined
    ? optExpectedFont.value
    : (nestedFont.ok && nestedFont.value !== undefined ? nestedFont.value : (!readFailed(optFontHash) ? optFontHash.value : undefined));
  const snapOptions = {
    syntheticSlotOffsets: optSynthetic.ok && optSynthetic.value === true,
    allowDuplicateTemplateKeys: optAllowDupKeys.ok && optAllowDupKeys.value === true,
    allowDuplicateTemplateIds: optAllowDupIds.ok && optAllowDupIds.value === true,
  };

  const ctx = { expectedVersion };
  const { header, sections } = parseSections(bytes, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), ctx, report);
  report.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dv = report.dv;

  const byType = checkKnownSectionLayouts(sections, bytes.byteLength, report);
  detail.sections = sections.map((s) => ({
    index: s.index,
    sectionType: s.sectionType,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    byteOffset: s.byteOffset,
    byteLength: s.byteLength,
  }));

  if (header) {
    // A zero schemaHash is never a legitimate package value, regardless of
    // whether the caller pinned an expectation (null/false disables the
    // comparison but must not bless a zero hash).
    if (header.schemaHash === 0) {
      errors.push({
        code: 'SCHEMA_HASH_INVALID',
        message: 'schemaHash must be non-zero',
        detail: { actual: header.schemaHash },
      });
    }
    if (expectedSchemaHash !== null && expectedSchemaHash !== false) {
      const expectedNum = typeof expectedSchemaHash === 'string' ? Number(expectedSchemaHash) : expectedSchemaHash;
      if (header.schemaHash !== 0 && header.schemaHash !== expectedNum) {
        errors.push({
          code: 'SCHEMA_HASH_MISMATCH',
          message: `schemaHash mismatch (header ${hex32(header.schemaHash)} != expected ${hex32(expectedNum)})`,
          detail: { expected: expectedNum, actual: header.schemaHash },
        });
      }
    }
    if (expectedEngineHash !== undefined && expectedEngineHash !== null && header.engineHash !== expectedEngineHash) {
      errors.push({
        code: 'ENGINE_HASH_MISMATCH',
        message: `engineHash mismatch (header ${hex32(header.engineHash)} != expected ${hex32(expectedEngineHash)})`,
        detail: { expected: expectedEngineHash, actual: header.engineHash },
      });
    }
    if (expectedFontProfileHash !== undefined && expectedFontProfileHash !== null && header.fontProfileHash !== expectedFontProfileHash) {
      errors.push({
        code: 'FONT_PROFILE_HASH_MISMATCH',
        message: `fontProfileHash mismatch (header ${hex32(header.fontProfileHash)} != expected ${hex32(expectedFontProfileHash)})`,
        detail: { expected: expectedFontProfileHash, actual: header.fontProfileHash },
      });
    }
  }

  // Snapshot the expectation fields exactly once: a hostile accessor must be
  // reported, never silently change the compared value between reads.
  const optByteLength = safeReadOption(options, 'byteLength');
  if (!optByteLength.ok) {
    pushOptionReadError(errors, 'OPTIONS_UNREADABLE', 'validateAir1Bytes: options.byteLength accessor threw while reading');
  } else if (optByteLength.value !== undefined) {
    const expectedByteLength = optByteLength.value;
    if (!Number.isInteger(expectedByteLength) || expectedByteLength < 0 || bytes.byteLength !== expectedByteLength) {
      errors.push({
        code: 'BYTE_LENGTH_MISMATCH',
        message: `byteLength ${bytes.byteLength} != expected manifest byteLength ${String(expectedByteLength)}`,
        detail: { expected: expectedByteLength, actual: bytes.byteLength },
      });
    }
  }
  const optSha256 = safeReadOption(options, 'sha256');
  if (!optSha256.ok) {
    pushOptionReadError(errors, 'OPTIONS_UNREADABLE', 'validateAir1Bytes: options.sha256 accessor threw while reading');
  } else if (optSha256.value !== undefined) {
    // A present-but-unusable expectation (empty string, non-string) must be
    // rejected honestly instead of silently skipping the digest check.
    if (typeof optSha256.value !== 'string' || optSha256.value.length === 0) {
      errors.push({
        code: 'SHA256_MISMATCH',
        message: 'validateAir1Bytes: options.sha256 must be a non-empty hex string when provided',
        detail: { expected: optSha256.value, actual: null },
      });
    } else {
      const actualSha = sha256Hex(bytes);
      const expectedSha = optSha256.value.toLowerCase();
      detail.sha256 = actualSha;
      detail.expectedSha256 = expectedSha;
      detail.sha256Matches = actualSha === expectedSha;
      if (!detail.sha256Matches) {
        errors.push({
          code: 'SHA256_MISMATCH',
          message: `SHA-256 mismatch: actual ${actualSha} != expected ${expectedSha}`,
          detail: { expected: expectedSha, actual: actualSha },
        });
      }
    }
  }

  const stringInfo = parseStringPool(byType.get(SEC_STRINGS), dv, bytes.byteLength, report);
  const patchInfo = checkStatePatches(byType, dv, report);
  const slotInfo = checkSlots(byType, dv, stringInfo, report);
  const tplInfo = checkTemplatesAndNodes(byType, dv, stringInfo, slotInfo, patchInfo, bytes.byteLength, report, snapOptions);

  // Slots not owned by any template: validate ownerNodeLocalIndex against SEC_NODES when present.
  const totalNodes = byType.get(SEC_NODES)?.layoutOk ? byType.get(SEC_NODES).elementCount : null;
  if (totalNodes !== null && slotInfo.slotCount !== null) {
    const owned = new Uint8Array(slotInfo.slotCount);
    for (const t of tplInfo.templates) {
      if (t.firstSlotIndex + t.slotCount <= slotInfo.slotCount) {
        for (let s = t.firstSlotIndex; s < t.firstSlotIndex + t.slotCount; s += 1) owned[s] = 1;
      }
    }
    for (let s = 0; s < slotInfo.slotCount; s += 1) {
      if (!owned[s] && slotInfo.meta[s] && totalNodes > 0 && slotInfo.meta[s].ownerNodeLocalIndex >= totalNodes) {
        errors.push({
          code: 'SLOT_OWNER_NODE_OUT_OF_BOUNDS',
          sectionType: SEC_SLOTS,
          message: `unowned slot[${s}] ownerNodeLocalIndex (ownerNodeIndex) ${slotInfo.meta[s].ownerNodeLocalIndex} out of range [0, ${totalNodes})`,
          detail: { slotIndex: s, ownerNodeLocalIndex: slotInfo.meta[s].ownerNodeLocalIndex, nodeCount: totalNodes },
        });
      }
    }
  }

  const envSec = byType.get(SEC_ENV_BIND);
  if (envSec && envSec.layoutOk) {
    for (let i = 0; i < envSec.elementCount; i += 1) {
      const reservedWord = dv.getUint32(envSec.byteOffset + i * ENV_BIND_STRIDE + 28, true);
      if (reservedWord !== 0) {
        errors.push({
          code: 'ENV_BIND_RESERVED_NONZERO',
          sectionType: SEC_ENV_BIND,
          message: `envBind[${i}].reserved at slot 7 must be 0, got ${reservedWord}`,
          detail: { index: i, reserved: reservedWord },
        });
      }
    }
  }

  const hasSyntheticFlag = tplInfo.syntheticByFlag || snapOptions.syntheticSlotOffsets;
  if (hasSyntheticFlag) {
    warnings.push(SYNTHETIC_SLOT_WARNING);
    warnings.push(SYNTHETIC_SLOT_WARNING_TAG);
  }

  detail.schemaHash = header ? header.schemaHash : detail.schemaHash;
  detail.stringCount = stringInfo ? stringInfo.stringCount : null;
  detail.templateCount = tplInfo.templates.length;
  detail.slotCount = slotInfo.slotCount;
  detail.statePatchCount = patchInfo.stateDirCount;
  detail.nodeCount = totalNodes;
  detail.templates = tplInfo.templates;
  detail.templateKeys = tplInfo.templateKeys;
  detail.templateIds = tplInfo.templateIds;
  detail.syntheticSlotOffsets = hasSyntheticFlag;

  return finishResult(result, throwOnError, 'validateAir1Bytes');
}

function normalizeFileEntries(filesInput, errors) {
  const exact = new Map();
  const byBase = new Map();
  const ambiguousBase = new Set();
  const reportUnreadable = (where) => {
    if (errors && !errors.some((e) => e.code === 'FILES_UNREADABLE')) {
      errors.push({ code: 'FILES_UNREADABLE', message: `validatePackageBundle: file collection could not be read (${where})` });
    }
  };

  const addEntry = (rawKey, rawValue) => {
    let value = rawValue;
    try {
      if (rawValue && typeof rawValue === 'object' && !ArrayBuffer.isView(rawValue) && !(rawValue instanceof ArrayBuffer)) {
        const bytesField = safeReadOption(rawValue, 'bytes');
        const dataField = safeReadOption(rawValue, 'data');
        if (bytesField.ok && bytesField.value !== undefined) value = bytesField.value;
        else if (dataField.ok && dataField.value !== undefined) value = dataField.value;
      }
    } catch {
      reportUnreadable('entry value accessor');
      return;
    }
    const bytes = toBytes(value);
    if (!bytes || rawKey === undefined || rawKey === null) return;
    let key;
    try {
      key = String(rawKey).replace(/\\/g, '/');
    } catch {
      reportUnreadable('entry key conversion');
      return;
    }
    exact.set(key, bytes);
    const base = key.slice(key.lastIndexOf('/') + 1);
    if (byBase.has(base) && byBase.get(base) !== bytes) ambiguousBase.add(base);
    else byBase.set(base, bytes);
  };

  try {
    if (filesInput instanceof Map) {
      for (const [k, v] of filesInput.entries()) addEntry(k, v);
    } else if (Array.isArray(filesInput)) {
      for (const item of filesInput) {
        if (Array.isArray(item) && item.length >= 2) addEntry(item[0], item[1]);
        else if (item && typeof item === 'object') {
          const pick = (keys) => {
            for (const key of keys) {
              const snap = safeReadOption(item, key);
              if (snap.ok && snap.value !== undefined) return snap.value;
            }
            return undefined;
          };
          const keyValue = pick(['file', 'path', 'fileName', 'name', 'gameId']);
          const bytesValue = pick(['bytes', 'data', 'buffer']);
          addEntry(keyValue, bytesValue !== undefined ? bytesValue : item);
        }
      }
    } else if (filesInput && typeof filesInput === 'object') {
      for (const [k, v] of Object.entries(filesInput)) addEntry(k, v);
    }
  } catch {
    reportUnreadable('file collection iteration');
  }

  const resolve = (candidates) => {
    for (const c of candidates) {
      if (c === undefined || c === null) continue;
      const key = String(c).replace(/\\/g, '/');
      if (exact.has(key)) return exact.get(key);
    }
    for (const c of candidates) {
      if (c === undefined || c === null) continue;
      const base = String(c).replace(/\\/g, '/').split('/').pop();
      if (byBase.has(base) && !ambiguousBase.has(base)) return byBase.get(base);
    }
    return null;
  };

  return { resolve, exactCount: exact.size };
}

function isSyntheticManifestEntry(syntheticSlotOffsets, slotOffsetsMode, syntheticSlotOffsetsMode) {
  return syntheticSlotOffsets === true
    || slotOffsetsMode === SYNTHETIC_SLOT_OFFSETS_MODE
    || syntheticSlotOffsetsMode === SYNTHETIC_SLOT_OFFSETS_MODE;
}

export function validatePackageBundle(filesMapOrArrayBufferMap, manifestJson, options = {}) {
  const optsRaw = options && typeof options === 'object' ? options : {};
  const errors = [];
  const warnings = [];
  const warningDetails = [];
  const info = {
    schemaVersion: null,
    fileCount: 0,
    validatedFileCount: 0,
    totalBytes: 0,
    templateCount: 0,
    templateKeys: [],
    packages: [],
    warnings: warningDetails,
    sha256: { verified: 0, mismatched: 0 },
    syntheticSlotOffsets: false,
  };
  const result = { ok: false, errors, warnings, info };

  // Snapshot bundle options once (hostile accessors become structured errors).
  const bThrow = safeReadOption(optsRaw, 'throwOnError');
  const bStrict = safeReadOption(optsRaw, 'strictManifestVersion');
  const bAllowKeys = safeReadOption(optsRaw, 'allowDuplicateTemplateKeys');
  const bAllowIds = safeReadOption(optsRaw, 'allowDuplicateTemplateIds');
  const bExpectedVersion = safeReadOption(optsRaw, 'expectedVersion');
  const bExpectedSchema = safeReadOption(optsRaw, 'expectedSchemaHash');
  const bExpectedEngine = safeReadOption(optsRaw, 'expectedEngineHash');
  const bExpectedFont = safeReadOption(optsRaw, 'expectedFontProfileHash');
  const bSyntheticFromManifest = safeReadOption(optsRaw, 'syntheticFromManifest');
  const bundleOptSnaps = [
    ['throwOnError', bThrow], ['strictManifestVersion', bStrict],
    ['allowDuplicateTemplateKeys', bAllowKeys], ['allowDuplicateTemplateIds', bAllowIds],
    ['expectedVersion', bExpectedVersion], ['expectedSchemaHash', bExpectedSchema],
    ['expectedEngineHash', bExpectedEngine], ['expectedFontProfileHash', bExpectedFont],
    ['syntheticFromManifest', bSyntheticFromManifest],
  ];
  const unreadableBundleOpts = bundleOptSnaps.filter(([, snap]) => !snap.ok).map(([key]) => key);
  if (unreadableBundleOpts.length > 0) {
    pushOptionReadError(errors, 'OPTIONS_UNREADABLE', `validatePackageBundle: option accessor(s) threw while reading: ${unreadableBundleOpts.join(', ')}`);
  }
  const throwOnError = bThrow.ok && bThrow.value === true;
  const strictManifestVersion = bStrict.ok && bStrict.value === true;
  const optAllowDupKeys = bAllowKeys.ok && bAllowKeys.value === true;
  const optAllowDupIds = bAllowIds.ok && bAllowIds.value === true;
  const optExpectedVersion = bExpectedVersion.ok ? bExpectedVersion.value : undefined;
  const optExpectedSchemaHash = bExpectedSchema.ok ? bExpectedSchema.value : undefined;
  const optExpectedEngineHash = bExpectedEngine.ok ? bExpectedEngine.value : undefined;
  const optExpectedFontProfileHash = bExpectedFont.ok ? bExpectedFont.value : undefined;
  const optSyntheticFromManifest = bSyntheticFromManifest.ok ? bSyntheticFromManifest.value : undefined;

  let manifest = manifestJson;
  if (typeof manifest === 'string') {
    try {
      manifest = JSON.parse(manifest.replace(/\r\n?/g, '\n'));
    } catch (err) {
      errors.push({
        code: 'MANIFEST_INVALID',
        message: `manifest JSON string failed to parse: ${err && err.message ? err.message : String(err)}`,
      });
      return finishResult(result, throwOnError, 'validatePackageBundle');
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push({ code: 'MANIFEST_INVALID', message: 'validatePackageBundle: manifestJson must be an object or JSON string' });
    return finishResult(result, throwOnError, 'validatePackageBundle');
  }

  // Snapshot manifest fields once behind safe reads; unreadable fields are
  // reported instead of penetrating as uncaught exceptions.
  const mSchemaVersion = safeReadOption(manifest, 'schemaVersion');
  const mFormat = safeReadOption(manifest, 'format');
  const mGames = safeReadOption(manifest, 'games');
  const mAllowKeys = safeReadOption(manifest, 'allowDuplicateTemplateKeys');
  const mAllowIds = safeReadOption(manifest, 'allowDuplicateTemplateIds');
  const mHashes = safeReadOption(manifest, 'hashes');
  const mFormatVersion = safeReadOption(manifest, 'formatVersion');
  const mSynthetic = safeReadOption(manifest, 'syntheticSlotOffsets');
  const mSlotOffsetsMode = safeReadOption(manifest, 'slotOffsetsMode');
  const mSyntheticMode = safeReadOption(manifest, 'syntheticSlotOffsetsMode');
  const unreadableManifestKeys = [
    ['schemaVersion', mSchemaVersion], ['format', mFormat], ['games', mGames],
    ['allowDuplicateTemplateKeys', mAllowKeys], ['allowDuplicateTemplateIds', mAllowIds],
    ['hashes', mHashes], ['formatVersion', mFormatVersion],
    ['syntheticSlotOffsets', mSynthetic], ['slotOffsetsMode', mSlotOffsetsMode],
    ['syntheticSlotOffsetsMode', mSyntheticMode],
  ].filter(([, snap]) => !snap.ok).map(([key]) => key);
  if (unreadableManifestKeys.length > 0) {
    pushOptionReadError(errors, 'MANIFEST_UNREADABLE', `validatePackageBundle: manifest accessor(s) threw while reading: ${unreadableManifestKeys.join(', ')}`);
    return finishResult(result, throwOnError, 'validatePackageBundle');
  }

  info.schemaVersion = mSchemaVersion.value ?? null;
  if (mSchemaVersion.value === undefined || mSchemaVersion.value !== MANIFEST_SCHEMA_VERSION) {
    if (strictManifestVersion) {
      errors.push({
        code: 'MANIFEST_SCHEMA_VERSION_UNSUPPORTED',
        message: `manifest schemaVersion '${String(mSchemaVersion.value)}' != expected '${MANIFEST_SCHEMA_VERSION}'`,
        detail: { expected: MANIFEST_SCHEMA_VERSION, actual: mSchemaVersion.value },
      });
    } else {
      warnings.push(`manifest schemaVersion '${String(mSchemaVersion.value)}' differs from '${MANIFEST_SCHEMA_VERSION}'`);
    }
  }
  if (mFormat.value !== undefined && mFormat.value !== 'AIR1') {
    warnings.push(`manifest format '${String(mFormat.value)}' differs from 'AIR1'`);
  }

  const games = mGames.value;
  if (!Array.isArray(games) || games.length === 0) {
    errors.push({ code: 'MANIFEST_INVALID', message: 'manifest.games must be a non-empty array' });
    return finishResult(result, throwOnError, 'validatePackageBundle');
  }

  const { resolve } = normalizeFileEntries(filesMapOrArrayBufferMap, errors);
  const allowDuplicateTemplateKeys = optAllowDupKeys || mAllowKeys.value === true;
  const allowDuplicateTemplateIds = optAllowDupIds || mAllowIds.value === true;
  const manifestHashes = mHashes.value && typeof mHashes.value === 'object' ? mHashes.value : {};
  const hSchema = safeReadOption(manifestHashes, 'schemaHash');
  const hEngine = safeReadOption(manifestHashes, 'engineHash');
  const hFont = safeReadOption(manifestHashes, 'fontProfileHash');
  if (!hSchema.ok || !hEngine.ok || !hFont.ok) {
    pushOptionReadError(errors, 'MANIFEST_UNREADABLE', 'validatePackageBundle: manifest.hashes accessor threw while reading');
    return finishResult(result, throwOnError, 'validatePackageBundle');
  }
  const expectedVersion = optExpectedVersion !== undefined ? optExpectedVersion : (mFormatVersion.value ?? FORMAT_VERSION);
  const defaultSchemaHash = optExpectedSchemaHash !== undefined
    ? optExpectedSchemaHash
    : (hSchema.value !== undefined ? hSchema.value : EXPECTED_SCHEMA_HASH);
  const defaultEngineHash = optExpectedEngineHash !== undefined ? optExpectedEngineHash : hEngine.value;
  const defaultFontProfileHash = optExpectedFontProfileHash !== undefined ? optExpectedFontProfileHash : hFont.value;

  const globalSynthetic = mSynthetic.value === true
    || mSlotOffsetsMode.value === SYNTHETIC_SLOT_OFFSETS_MODE
    || mSyntheticMode.value === SYNTHETIC_SLOT_OFFSETS_MODE;

  const keyOwners = new Map();
  const syntheticGames = [];
  const seenGameIds = new Set();

  for (let gi = 0; gi < games.length; gi += 1) {
    const gm = games[gi];
    const pkgWarnings = [];
    if (!gm || typeof gm !== 'object') {
      errors.push({ code: 'MANIFEST_ENTRY_INVALID', message: `manifest.games[${gi}] must be an object` });
      continue;
    }
    // Snapshot this entry's fields once behind safe reads.
    const eGameId = safeReadOption(gm, 'gameId');
    const eId = safeReadOption(gm, 'id');
    const eFile = safeReadOption(gm, 'file');
    const eFileName = safeReadOption(gm, 'fileName');
    const eStandalone = safeReadOption(gm, 'standalone');
    const eSha256 = safeReadOption(gm, 'sha256');
    const eByteLength = safeReadOption(gm, 'byteLength');
    const eTemplateCount = safeReadOption(gm, 'templateCount');
    const eSchemaHash = safeReadOption(gm, 'schemaHash');
    const eEngineHash = safeReadOption(gm, 'engineHash');
    const eFontProfileHash = safeReadOption(gm, 'fontProfileHash');
    const eSynthetic = safeReadOption(gm, 'syntheticSlotOffsets');
    const eSlotOffsetsMode = safeReadOption(gm, 'slotOffsetsMode');
    const eSyntheticMode = safeReadOption(gm, 'syntheticSlotOffsetsMode');
    const entrySnaps = [
      eGameId, eId, eFile, eFileName, eStandalone, eSha256, eByteLength,
      eTemplateCount, eSchemaHash, eEngineHash, eFontProfileHash,
      eSynthetic, eSlotOffsetsMode, eSyntheticMode,
    ];
    if (entrySnaps.some((snap) => !snap.ok)) {
      errors.push({ code: 'MANIFEST_ENTRY_INVALID', message: `manifest.games[${gi}] field accessor threw while reading` });
      continue;
    }
    const gameId = typeof eGameId.value === 'string' ? eGameId.value : (typeof eId.value === 'string' ? eId.value : `index:${gi}`);
    const file = eFile.value ?? eFileName.value ?? `bin/${gameId}.air1`;
    if (seenGameIds.has(gameId)) {
      errors.push({
        code: 'MANIFEST_DUPLICATE_GAME',
        message: `manifest lists duplicate gameId '${gameId}' at entries ${gi} and earlier`,
        detail: { gameId, index: gi },
      });
    }
    seenGameIds.add(gameId);

    const pkgInfo = {
      gameId,
      file,
      ok: false,
      sha256: null,
      expectedSha256: typeof eSha256.value === 'string' ? eSha256.value.toLowerCase() : null,
      sha256Matches: null,
      byteLength: null,
      expectedByteLength: eByteLength.value !== undefined ? eByteLength.value : null,
      byteLengthMatches: null,
      templateCount: 0,
      templateKeys: [],
      warnings: pkgWarnings,
    };
    info.packages.push(pkgInfo);
    info.fileCount += 1;

    const bytes = resolve([eFile.value, eFileName.value, `bin/${gameId}.air1`, `${gameId}.air1`, gameId, file]);
    if (!bytes) {
      errors.push({
        code: 'FILE_MISSING',
        message: `missing AIR1 bytes for manifest entry gameId='${gameId}' file='${String(file)}'`,
        detail: { gameId, file },
      });
      continue;
    }
    pkgInfo.byteLength = bytes.byteLength;
    info.totalBytes += bytes.byteLength;
    info.validatedFileCount += 1;

    if (pkgInfo.expectedByteLength !== null) {
      if (!Number.isInteger(pkgInfo.expectedByteLength) || pkgInfo.expectedByteLength < 0 || bytes.byteLength !== pkgInfo.expectedByteLength) {
        pkgInfo.byteLengthMatches = false;
        errors.push({
          code: 'BYTE_LENGTH_MISMATCH',
          message: `[${gameId}] byteLength ${bytes.byteLength} != manifest byteLength ${pkgInfo.expectedByteLength} (${file})`,
          detail: { gameId, file, expected: pkgInfo.expectedByteLength, actual: bytes.byteLength },
        });
      } else {
        pkgInfo.byteLengthMatches = true;
      }
    }

    const actualSha = sha256Hex(bytes);
    pkgInfo.sha256 = actualSha;
    if (typeof eSha256.value === 'string' && eSha256.value.length > 0) {
      const expectedSha = eSha256.value.toLowerCase();
      pkgInfo.sha256Matches = actualSha === expectedSha;
      if (pkgInfo.sha256Matches) {
        info.sha256.verified += 1;
      } else {
        info.sha256.mismatched += 1;
        errors.push({
          code: 'SHA256_MISMATCH',
          message: `[${gameId}] SHA256_MISMATCH for ${file}: actual sha256 ${actualSha} != manifest sha256 ${expectedSha}`,
          detail: { gameId, file, expected: expectedSha, actual: actualSha },
        });
      }
    } else {
      errors.push({
        code: 'MANIFEST_ENTRY_INVALID',
        message: `[${gameId}] manifest entry missing sha256 hex string`,
        detail: { gameId, file },
      });
    }

    const single = validateAir1Bytes(bytes, {
      expectedVersion,
      expectedSchemaHash: eSchemaHash.value !== undefined && eSchemaHash.value !== null ? eSchemaHash.value : defaultSchemaHash,
      expectedEngineHash: eEngineHash.value !== undefined && eEngineHash.value !== null ? eEngineHash.value : defaultEngineHash,
      expectedFontProfileHash: eFontProfileHash.value !== undefined && eFontProfileHash.value !== null ? eFontProfileHash.value : defaultFontProfileHash,
      allowDuplicateTemplateKeys,
      allowDuplicateTemplateIds,
    });
    for (const e of single.errors) {
      errors.push({
        code: e.code,
        message: `[${gameId}] ${e.message}`,
        ...(e.sectionType !== undefined ? { sectionType: e.sectionType } : {}),
        detail: { ...(e.detail || {}), gameId, file },
      });
    }
    for (const w of single.warnings) {
      if (!pkgWarnings.includes(w)) pkgWarnings.push(w);
      if (!warnings.includes(w)) warnings.push(w);
    }

    pkgInfo.templateCount = single.info.templateCount || 0;
    pkgInfo.templateKeys = (single.info.templateKeys || []).slice();
    info.templateCount += pkgInfo.templateCount;
    for (const key of pkgInfo.templateKeys) {
      info.templateKeys.push(key);
      if (!keyOwners.has(key)) keyOwners.set(key, []);
      keyOwners.get(key).push({ gameId, file, templateIndex: pkgInfo.templateKeys.indexOf(key) });
    }

    if (Number.isInteger(eTemplateCount.value) && single.info.templateCount !== eTemplateCount.value) {
      warnings.push(`[${gameId}] manifest templateCount ${eTemplateCount.value} differs from parsed SEC_TEMPLATES count ${single.info.templateCount}`);
    }
    if (single.info.syntheticSlotOffsets || isSyntheticManifestEntry(eSynthetic.value, eSlotOffsetsMode.value, eSyntheticMode.value) || (globalSynthetic && optSyntheticFromManifest !== false)) {
      pkgInfo.syntheticSlotOffsets = true;
      info.syntheticSlotOffsets = true;
      syntheticGames.push(gameId);
      if (!pkgWarnings.includes(SYNTHETIC_SLOT_WARNING)) pkgWarnings.push(SYNTHETIC_SLOT_WARNING);
      if (!pkgWarnings.includes(SYNTHETIC_SLOT_WARNING_TAG)) pkgWarnings.push(SYNTHETIC_SLOT_WARNING_TAG);
      if (!warnings.includes(SYNTHETIC_SLOT_WARNING_TAG)) warnings.push(SYNTHETIC_SLOT_WARNING_TAG);
    } else {
      pkgInfo.syntheticSlotOffsets = false;
    }
    pkgInfo.info = single.info;
    pkgInfo.ok = single.ok && pkgInfo.sha256Matches !== false && pkgInfo.byteLengthMatches !== false;
  }

  for (const [key, owners] of keyOwners.entries()) {
    if (key === 0 || owners.length <= 1) continue;
    const gamesInvolved = new Set(owners.map((o) => o.gameId));
    if (gamesInvolved.size <= 1) continue;
    const desc = owners.map((o) => `${o.gameId}(templateIndex=${o.templateIndex})`).join(', ');
    if (allowDuplicateTemplateKeys) {
      info.duplicateTemplateKeysAllowed = info.duplicateTemplateKeysAllowed || [];
      info.duplicateTemplateKeysAllowed.push({ templateKeyU32: key, owners });
    } else {
      errors.push({
        code: 'DUPLICATE_TEMPLATE_KEY',
        message: `duplicate templateKeyU32 ${hex32(key)} across packages: ${desc} (pass allowDuplicateTemplateKeys: true to allow)`,
        detail: { templateKeyU32: key, occurrences: owners },
      });
    }
  }

  if (info.syntheticSlotOffsets) {
    if (!warnings.includes(SYNTHETIC_SLOT_WARNING)) warnings.push(SYNTHETIC_SLOT_WARNING);
    warnings.push(`syntheticSlotOffsets=true for [${syntheticGames.join(', ')}]: slot offsets use ${SYNTHETIC_SLOT_OFFSETS_MODE} (warning only, not an error)`);
    warningDetails.push({
      code: 'SYNTHETIC_SLOT_OFFSETS',
      message: SYNTHETIC_SLOT_WARNING,
      mode: SYNTHETIC_SLOT_OFFSETS_MODE,
      games: syntheticGames,
    });
  }

  info.totalTemplates = info.templateCount;
  return finishResult(result, throwOnError, 'validatePackageBundle');
}
