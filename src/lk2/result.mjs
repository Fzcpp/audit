import { asUint8Array } from '../ir/bytes.mjs';

export const LKO2_MAGIC = 'LKO2';
export const LKO2_MAGIC_BYTES = Uint8Array.of(0x4c, 0x4b, 0x4f, 0x32);
export const LKO2_VERSION = 2;
export const LKO2_STATUS_OK = 0;
export const LKO2_STATUS_RESYNC = 1;
export const LKO2_STATUS_PROTOCOL_ERROR = 2;
export const OUT_FLAG_FULL_SNAPSHOT = 0x01;
export const BOX_FLAG_RECT = 0x01;
export const BOX_FLAG_CONTENT = 0x02;
export const MAX_RESULT_COUNT = 1000000;

export const RESULT_STATS_FIELDS = Object.freeze([
  'cacheHits',
  'cacheMisses',
  'invalidatedNodes',
  'reflowNodes',
  'templateHits',
  'templateMisses',
  'templateEntries',
  'templateBytes',
]);

function safeOptionGet(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  const type = typeof obj;
  if (type !== 'object' && type !== 'function') return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeReadProp(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function readState(obj, key, label) {
  try {
    return obj[key];
  } catch {
    throw new TypeError(`${label}: could not read ${key}`);
  }
}

function isSafeNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const SOA_META_WRITE_FIELDS = [
  'frameId', 'status', 'flags', 'fullSnapshot',
  'frameStamp', 'boxCount', 'lineGroupCount', 'lineCount', 'removedCount',
];

function findDescriptor(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== undefined) {
    const desc = Object.getOwnPropertyDescriptor(cur, key);
    if (desc !== undefined) return desc;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

function assertWritableDataField(obj, key, label) {
  let desc;
  try {
    desc = findDescriptor(obj, key);
  } catch {
    throw new TypeError(`readResultToSoA: ${label} must be writable (use createResultSoA())`);
  }
  if (desc === undefined) {
    let extensible;
    try {
      extensible = Object.isExtensible(obj);
    } catch {
      throw new TypeError(`readResultToSoA: ${label} must be writable (use createResultSoA())`);
    }
    if (!extensible) {
      throw new TypeError(`readResultToSoA: ${label} must be writable (use createResultSoA())`);
    }
    return;
  }
  if (!('value' in desc) || desc.writable !== true) {
    throw new TypeError(`readResultToSoA: ${label} must be writable (use createResultSoA())`);
  }
}

function assertSoaMetaWritable(soa) {
  for (const field of SOA_META_WRITE_FIELDS) {
    assertWritableDataField(soa, field, `soa.${field}`);
  }
}

function assertSoaStatsWritable(stats) {
  for (let i = 0; i < 8; i += 1) {
    assertWritableDataField(stats, String(i), 'soa.stats');
  }
}

function assertSoaSectionsWritable(soa, counts) {
  const statics = [
    'boxDirtyStamp', 'lineDirtyStamp', 'removedSlots',
    'boxIds', 'boxFlags', 'boxRect', 'boxContent',
    'lineNodeIds', 'lineNodeRev', 'nodeLineOffset', 'nodeLineCount',
    'lineStart', 'lineEnd', 'lineX', 'lineWidth',
    'lineBaseline', 'removedIds',
  ];
  for (const name of statics) {
    let arr;
    try {
      arr = soa[name];
    } catch {
      throw new TypeError(`readResultToSoA: soa.${name} must be writable (use createResultSoA())`);
    }
    if (arr === undefined || arr === null) continue;
    const isIdx = (idx) => {
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) return;
      const isTypedView = ArrayBuffer.isView(arr);
      if (isTypedView) return;
      let desc;
      try {
        desc = findDescriptor(arr, String(idx));
      } catch {
        throw new TypeError(`readResultToSoA: soa.${name} must be writable (use createResultSoA())`);
      }
      if (desc === undefined || desc === null) {
        let arrExtensible;
        try {
          arrExtensible = Object.isExtensible(arr);
        } catch {
          throw new TypeError(`readResultToSoA: soa.${name} must be writable (use createResultSoA())`);
        }
        if (!arrExtensible) {
          throw new TypeError(`readResultToSoA: soa.${name} must be writable (use createResultSoA())`);
        }
        return;
      }
      if (!('value' in desc) || desc.writable !== true) {
        throw new TypeError(`readResultToSoA: soa.${name} must be writable (use createResultSoA())`);
      }
    };
    if (name === 'boxDirtyStamp' || name === 'lineDirtyStamp' || name === 'removedSlots') {
      if (counts.removedCount > 0) isIdx(0);
      if (counts.boxCount > 0 && name !== 'removedSlots') isIdx(0);
      if (counts.lineGroupCount > 0 && name === 'lineDirtyStamp') isIdx(0);
    } else if (name === 'removedIds') {
      if (counts.removedCount > 0) isIdx(0);
    } else if (name.startsWith('box')) {
      if (counts.boxCount > 0) isIdx(0);
    } else if (name.startsWith('lineNode') || name.startsWith('nodeLine')) {
      if (counts.lineGroupCount > 0) isIdx(0);
    } else {
      if (counts.lineCount > 0) isIdx(0);
    }
  }
}

function readNonNegIntOption(obj, key, label) {
  const value = safeOptionGet(obj, key);
  if (value === undefined) return undefined;
  if (!isSafeNonNegativeInt(value)) {
    throw new TypeError(`${label}: ${key} must be a non-negative safe integer`);
  }
  return value + 0;
}

function readByteLengthOption(obj, label) {
  const value = safeOptionGet(obj, 'byteLength');
  if (value === undefined) return undefined;
  if (!isSafeNonNegativeInt(value)) {
    throw new TypeError(`${label}: byteLength must be a non-negative safe integer`);
  }
  return value + 0;
}

function readExpectedFrameIdOption(obj, label) {
  const value = safeOptionGet(obj, 'expectedFrameId');
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new TypeError(`${label}: expectedFrameId must be a u32 integer`);
  }
  return value + 0;
}

function readAllowNonZeroStatus(obj) {
  return safeOptionGet(obj, 'allowNonZeroStatus') === true;
}

function readIdToSlotForCreate(obj) {
  const value = safeOptionGet(obj, 'idToSlot');
  if (value === undefined || value === null) return null;
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError('createResultSoA idToSlot: expected Uint32Array-like mapping (value = slot + 1, 0 = none)');
  }
  if (!isSafeNonNegativeInt(length)) {
    throw new TypeError('createResultSoA idToSlot: expected Uint32Array-like mapping (value = slot + 1, 0 = none)');
  }
  return value;
}

function readIdToSlotFromSoa(soa, label) {
  let value;
  try {
    value = soa.idToSlot;
  } catch {
    throw new TypeError(`${label}: soa.idToSlot must be Uint32Array-like or null`);
  }
  if (value === undefined || value === null) return null;
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError(`${label}: soa.idToSlot must be Uint32Array-like or null`);
  }
  if (!isSafeNonNegativeInt(length)) {
    throw new TypeError(`${label}: soa.idToSlot must be Uint32Array-like or null`);
  }
  return value;
}

function readIdToSlotFromOptions(obj) {
  const value = safeOptionGet(obj, 'idToSlot');
  if (value === undefined || value === null) return null;
  return value;
}

function validateIdToSlotLength(idToSlot, label) {
  if (idToSlot === null || idToSlot === undefined) return null;
  let length;
  try {
    length = idToSlot.length;
  } catch {
    throw new TypeError(`${label}: idToSlot must be Uint32Array-like or null`);
  }
  if (!isSafeNonNegativeInt(length)) {
    throw new TypeError(`${label}: idToSlot must be Uint32Array-like or null`);
  }
  return idToSlot;
}

function readMappedSlot(idToSlot, id, capacity, label) {
  let mapped;
  try {
    mapped = idToSlot[id];
  } catch {
    throw new TypeError(`${label}: idToSlot[${id}] must be a u32 integer mapping`);
  }
  if (typeof mapped !== 'number' || !Number.isInteger(mapped) || mapped < 0 || mapped > 0xffffffff) {
    throw new TypeError(`${label}: idToSlot[${id}] must be a u32 integer mapping (value = slot + 1, 0 = none), got ${typeof mapped}`);
  }
  const slot = mapped + 0 - 1;
  if (slot >= capacity) {
    throw new RangeError(`${label}: idToSlot[${id}] slot ${slot} exceeds capacity ${capacity}`);
  }
  return slot;
}

function isPlainCreateOptions(obj) {
  if (obj === null || obj === undefined) return true;
  let isView = false;
  try {
    isView = ArrayBuffer.isView(obj);
  } catch {
    isView = false;
  }
  if (isView) return false;
  if (obj instanceof Number || obj instanceof String || obj instanceof Boolean) return false;
  const type = typeof obj;
  return type === 'object' && !Array.isArray(obj);
}

export class Lko2DecodeError extends Error {
  constructor(message, info = {}) {
    super(message);
    Object.defineProperty(this, 'name', {
      value: 'Lko2DecodeError',
      writable: false,
      enumerable: false,
      configurable: false,
    });
    const infoObj = info !== null && (typeof info === 'object' || typeof info === 'function') ? info : {};
    const fields = ['code', 'offset', 'byteLength', 'status', 'frameId', 'stats'];
    const values = {};
    for (const field of fields) {
      try {
        values[field] = infoObj[field];
      } catch {
        values[field] = undefined;
      }
    }
    this.code = typeof values.code === 'string' && values.code.length > 0 ? values.code : 'LKO2_DECODE_ERROR';
    if (values.offset !== undefined) this.offset = values.offset;
    if (values.byteLength !== undefined) this.byteLength = values.byteLength;
    if (values.status !== undefined) this.status = values.status;
    if (values.frameId !== undefined) this.frameId = values.frameId;
    if (values.stats !== undefined) this.stats = values.stats;
  }
}

function statusName(status) {
  if (status === LKO2_STATUS_OK) return 'ok';
  if (status === LKO2_STATUS_RESYNC) return 'resync_needed';
  if (status === LKO2_STATUS_PROTOCOL_ERROR) return 'protocol_error';
  return 'unknown';
}

function statsFromArray(values) {
  return {
    cacheHits: values[0],
    cacheMisses: values[1],
    invalidatedNodes: values[2],
    reflowNodes: values[3],
    templateHits: values[4],
    templateMisses: values[5],
    templateEntries: values[6],
    templateBytes: values[7],
  };
}

class Scanner {
  constructor(view, length, label, start = 0) {
    this.view = view;
    this.length = length;
    this.label = label;
    this.pos = start;
  }

  error(code, message) {
    throw new Lko2DecodeError(`${this.label}: ${message}`, {
      code,
      offset: this.pos,
      byteLength: this.length,
    });
  }

  need(count, what) {
    if (this.pos + count > this.length) {
      this.error('TRUNCATED', `truncated while reading ${what} at byte ${this.pos} (need ${count}, length ${this.length})`);
    }
  }

  u8(what = 'u8') {
    this.need(1, what);
    return this.view.getUint8(this.pos++);
  }

  u16(what = 'u16') {
    this.need(2, what);
    const value = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return value;
  }

  u32(what = 'u32') {
    this.need(4, what);
    const value = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return value;
  }

  f32(what = 'f32') {
    this.need(4, what);
    const value = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return value;
  }

  varint(what = 'varint') {
    let value = 0;
    let multiplier = 1;
    for (let index = 0; index < 5; index += 1) {
      this.need(1, what);
      const byte = this.view.getUint8(this.pos);
      this.pos += 1;
      if (index === 4 && byte > 0x0f) {
        this.error('VARINT_OVERFLOW', `u32 varint overflow while reading ${what} at byte ${this.pos - 1}`);
      }
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return value >>> 0;
      multiplier *= 128;
    }
    this.error('VARINT_UNTERMINATED', `unterminated u32 varint while reading ${what}`);
  }

  count(what, maxCount) {
    const value = this.varint(`${what} count`);
    if (value > maxCount) {
      this.error('COUNT_TOO_LARGE', `${what} count ${value} exceeds limit ${maxCount}`);
    }
    return value;
  }
}

function parseHeader(scanner, options, label) {
  scanner.pos = 0;
  const magic = [scanner.u8('magic[0]'), scanner.u8('magic[1]'), scanner.u8('magic[2]'), scanner.u8('magic[3]')];
  for (let i = 0; i < 4; i += 1) {
    if (magic[i] !== LKO2_MAGIC_BYTES[i]) {
      scanner.error('BAD_MAGIC', `bad magic (expected "LKO2", got 0x${magic.map((b) => b.toString(16).padStart(2, '0')).join('')})`);
    }
  }
  const version = scanner.u16('version');
  if (version !== LKO2_VERSION) {
    scanner.error('BAD_VERSION', `unsupported version ${version} (expected ${LKO2_VERSION})`);
  }
  const status = scanner.u8('status');
  if (status !== LKO2_STATUS_OK && status !== LKO2_STATUS_RESYNC && status !== LKO2_STATUS_PROTOCOL_ERROR) {
    scanner.error('BAD_STATUS', `invalid status ${status} (expected 0, 1, or 2)`);
  }
  const frameId = scanner.u32('frame_id');
  const flags = scanner.u8('flags');
  if ((flags & ~OUT_FLAG_FULL_SNAPSHOT) !== 0) {
    scanner.error('BAD_FLAGS', `unknown output flags 0x${flags.toString(16)}`);
  }
  const stats = new Array(8);
  for (let i = 0; i < 8; i += 1) stats[i] = scanner.varint(`stats[${RESULT_STATS_FIELDS[i]}]`);
  const expectedFrameId = options.expectedFrameId;
  if (expectedFrameId !== undefined) {
    if (typeof expectedFrameId !== 'number' || !Number.isInteger(expectedFrameId) || expectedFrameId < 0 || expectedFrameId > 0xffffffff) {
      throw new TypeError(`${label}: expectedFrameId must be a u32 integer`);
    }
    if (frameId !== expectedFrameId) {
      throw new Lko2DecodeError(`${label}: frame_id mismatch: result has ${frameId}, expected ${expectedFrameId}`, {
        code: 'FRAME_ID_MISMATCH',
        offset: scanner.pos,
        byteLength: scanner.length,
        frameId,
        stats: statsFromArray(stats),
      });
    }
  }
  return {
    version,
    status,
    frameId,
    flags,
    fullSnapshot: (flags & OUT_FLAG_FULL_SNAPSHOT) !== 0,
    stats,
    endPos: scanner.pos,
  };
}

function scanSections(scanner, header, limits, options) {
  const maxCount = options.maxCount;
  const idToSlot = limits ? limits.idToSlot : null;
  const capacity = limits ? limits.capacity : Infinity;
  const lineCapacity = limits ? limits.lineCapacity : Infinity;
  const label = scanner.label;

  const checkId = (id, what) => {
    if (id === 0 || id === 0xffffffff) {
      scanner.error('BAD_NODE_ID', `${what}: invalid node id ${id}`);
    }
  };
  const mapSlot = (id, what, ordinal) => {
    if (idToSlot) {
      let mapLength;
      try {
        mapLength = idToSlot.length;
      } catch {
        throw new TypeError(`${label}: idToSlot must be Uint32Array-like or null`);
      }
      if (!isSafeNonNegativeInt(mapLength)) {
        throw new TypeError(`${label}: idToSlot must be Uint32Array-like or null`);
      }
      if (id >= mapLength) {
        scanner.error('ID_UNMAPPED', `${what}: node id ${id} out of SoA idToSlot range (length=${mapLength})`);
      }
      let mapped;
      try {
        mapped = idToSlot[id];
      } catch {
        throw new TypeError(`${label}: idToSlot[${id}] must be a u32 integer mapping`);
      }
      if (typeof mapped !== 'number' || !Number.isInteger(mapped) || mapped < 0 || mapped > 0xffffffff) {
        throw new TypeError(`${label}: idToSlot[${id}] must be a u32 integer mapping (value = slot + 1, 0 = none)`);
      }
      if (mapped === 0) scanner.error('ID_UNMAPPED', `${what}: node id ${id} not mapped in SoA idToSlot`);
      const slot = mapped - 1;
      if (slot >= capacity) {
        scanner.error('SOA_CAPACITY', `${what}: slot ${slot} for node id ${id} exceeds SoA capacity ${capacity}`);
      }
      return slot;
    }
    if (ordinal >= capacity) {
      scanner.error('SOA_CAPACITY', `${what}: ordinal ${ordinal} exceeds SoA capacity ${capacity}`);
    }
    return ordinal;
  };

  let removedCount = 0;
  let boxCount = 0;
  let lineGroupCount = 0;
  let lineCount = 0;

  if (header.status !== LKO2_STATUS_OK) {
    if (header.fullSnapshot) {
      const c0 = scanner.count('error box', maxCount);
      const c1 = scanner.count('error line', maxCount);
      if (c0 !== 0 || c1 !== 0) {
        scanner.error('BAD_ERROR_FRAME', `status=${header.status} error frame must carry zero box/line counts, got ${c0}/${c1}`);
      }
    } else {
      const c0 = scanner.count('error removed', maxCount);
      const c1 = scanner.count('error box', maxCount);
      const c2 = scanner.count('error line', maxCount);
      if (c0 !== 0 || c1 !== 0 || c2 !== 0) {
        scanner.error('BAD_ERROR_FRAME', `status=${header.status} error frame must carry zero removed/box/line counts, got ${c0}/${c1}/${c2}`);
      }
    }
    if (scanner.pos !== scanner.length) {
      scanner.error('TRAILING_BYTES', `trailing ${scanner.length - scanner.pos} byte(s) after error frame`);
    }
    return { removedCount: 0, boxCount: 0, lineGroupCount: 0, lineCount: 0 };
  }

  const scanBoxes = () => {
    boxCount = scanner.count('box', maxCount);
    if (boxCount > capacity) {
      scanner.error('SOA_CAPACITY', `box count ${boxCount} exceeds SoA capacity ${capacity}`);
    }
    const seenBoxIds = new Set();
    for (let i = 0; i < boxCount; i += 1) {
      const id = scanner.varint(`box[${i}].node_id`);
      checkId(id, `box[${i}]`);
      if (seenBoxIds.has(id)) scanner.error('DUPLICATE_ID', `box[${i}]: duplicate node id ${id}`);
      seenBoxIds.add(id);
      const flags = scanner.u8(`box[${i}].flags`);
      if ((flags & ~0x03) !== 0) scanner.error('BAD_BOX_FLAGS', `box[${i}]: reserved flags bits set in 0x${flags.toString(16)}`);
      if (header.fullSnapshot ? flags !== 0x03 : flags === 0) {
        scanner.error('BAD_BOX_FLAGS', `box[${i}]: flags 0x${flags.toString(16)} invalid for full=${header.fullSnapshot}`);
      }
      mapSlot(id, `box[${i}]`, i);
      scanner.need(32, `box[${i}] rect/content`);
      scanner.pos += 32;
    }
  };

  const scanLines = () => {
    lineGroupCount = scanner.count('line group', maxCount);
    if (lineGroupCount > capacity) {
      scanner.error('SOA_CAPACITY', `line group count ${lineGroupCount} exceeds SoA capacity ${capacity}`);
    }
    const seenLineIds = new Set();
    for (let i = 0; i < lineGroupCount; i += 1) {
      const id = scanner.varint(`line[${i}].node_id`);
      checkId(id, `line[${i}]`);
      if (seenLineIds.has(id)) scanner.error('DUPLICATE_ID', `line[${i}]: duplicate node id ${id}`);
      seenLineIds.add(id);
      scanner.u32(`line[${i}].lines_rev`);
      const count = scanner.count(`line[${i}].lines`, maxCount);
      lineCount += count;
      if (lineCount > lineCapacity) {
        scanner.error('SOA_CAPACITY', `total line count ${lineCount} exceeds SoA lineCapacity ${lineCapacity}`);
      }
      mapSlot(id, `line[${i}]`, i);
      for (let j = 0; j < count; j += 1) {
        scanner.varint(`line[${i}][${j}].start`);
        scanner.varint(`line[${i}][${j}].end`);
        scanner.need(12, `line[${i}][${j}] x/width/baseline`);
        scanner.pos += 12;
      }
    }
  };

  if (header.fullSnapshot) {
    scanBoxes();
    scanLines();
  } else {
    removedCount = scanner.count('removed', maxCount);
    if (removedCount > capacity) {
      scanner.error('SOA_CAPACITY', `removed count ${removedCount} exceeds SoA capacity ${capacity}`);
    }
    const seenRemovedIds = new Set();
    for (let i = 0; i < removedCount; i += 1) {
      const id = scanner.varint(`removed[${i}]`);
      checkId(id, `removed[${i}]`);
      if (seenRemovedIds.has(id)) scanner.error('DUPLICATE_ID', `removed[${i}]: duplicate node id ${id}`);
      seenRemovedIds.add(id);
    }
    scanBoxes();
    scanLines();
  }
  if (scanner.pos !== scanner.length) {
    scanner.error('TRAILING_BYTES', `trailing ${scanner.length - scanner.pos} byte(s) after LKO2 frame`);
  }
  return { removedCount, boxCount, lineGroupCount, lineCount };
}

function resolveView(source, byteLengthOrSoa, soaOrOptions, maybeOptions, label) {
  let byteLength;
  let options;
  let view;
  if (typeof source === 'number') {
    const soa = soaOrOptions;
    options = maybeOptions || {};
    byteLength = byteLengthOrSoa;
    if (!isSafeNonNegativeInt(source)) throw new RangeError(`${label}: result pointer must be a non-negative integer, got ${source}`);
    if (!isSafeNonNegativeInt(byteLength)) throw new RangeError(`${label}: byteLength must be a non-negative integer, got ${typeof byteLength === 'number' ? byteLength : typeof byteLength}`);
    const ptr = source + 0;
    const len = byteLength + 0;
    let memory = safeOptionGet(options, 'memory');
    if (!memory && soa !== null && (typeof soa === 'object' || typeof soa === 'function')) {
      memory = safeOptionGet(soa, 'memory');
    }
    if (!memory && options !== null && (typeof options === 'object' || typeof options === 'function')) {
      const buf = safeOptionGet(options, 'buffer');
      if (buf !== null && buf !== undefined && typeof safeOptionGet(buf, 'byteLength') === 'number') memory = options;
    }
    const buffer = memory !== null && memory !== undefined ? safeOptionGet(memory, 'buffer') : undefined;
    const bufferByteLength = buffer !== null && buffer !== undefined ? safeOptionGet(buffer, 'byteLength') : undefined;
    if (!buffer || typeof bufferByteLength !== 'number' || !Number.isSafeInteger(bufferByteLength) || bufferByteLength < 0) {
      throw new TypeError(`${label}: pointer input requires options.memory (WebAssembly.Memory)`);
    }
    if (ptr > bufferByteLength || len > bufferByteLength - ptr) {
      throw new RangeError(`${label}: result range [${ptr}, ${ptr + len}) exceeds wasm memory (${bufferByteLength})`);
    }
    view = new DataView(buffer, ptr, len);
    return { view, byteLength: len, soa, options };
  }
  if (source === null || source === undefined || (typeof source !== 'object' && typeof source !== 'function')) {
    throw new TypeError('Expected a Uint8Array or ArrayBuffer');
  }
  let bytes;
  try {
    bytes = asUint8Array(source);
  } catch {
    throw new TypeError('Expected a Uint8Array or ArrayBuffer');
  }
  let soa;
  const isOptionsObject = byteLengthOrSoa !== null && typeof byteLengthOrSoa === 'object' && !ArrayBuffer.isView(byteLengthOrSoa);
  if (isOptionsObject) {
    soa = byteLengthOrSoa;
    options = soaOrOptions || {};
    const optByteLength = readByteLengthOption(options, label);
    if (optByteLength !== undefined) {
      if (optByteLength > bytes.byteLength) {
        throw new RangeError(`${label}: byteLength ${optByteLength} exceeds source length ${bytes.byteLength}`);
      }
      byteLength = optByteLength;
    } else {
      byteLength = bytes.byteLength;
    }
  } else {
    soa = soaOrOptions;
    options = maybeOptions || {};
    if (byteLengthOrSoa === undefined) {
      const optByteLength = readByteLengthOption(options, label);
      byteLength = optByteLength === undefined ? bytes.byteLength : optByteLength;
    } else if (byteLengthOrSoa === null) {
      byteLength = bytes.byteLength;
    } else {
      byteLength = byteLengthOrSoa;
    }
    if (!isSafeNonNegativeInt(byteLength)) throw new RangeError(`${label}: byteLength must be a non-negative integer, got ${typeof byteLength === 'number' ? byteLength : typeof byteLength}`);
    byteLength = byteLength + 0;
    if (byteLength > bytes.byteLength) {
      throw new RangeError(`${label}: byteLength ${byteLength} exceeds source length ${bytes.byteLength}`);
    }
  }
  view = new DataView(bytes.buffer, bytes.byteOffset, byteLength);
  return { view, byteLength, soa, options };
}

function normalizeOptions(options, label = 'options') {
  const rawMaxCount = readNonNegIntOption(options, 'maxCount', label);
  const maxCount = rawMaxCount === undefined ? MAX_RESULT_COUNT : rawMaxCount;
  const expectedFrameId = readExpectedFrameIdOption(options, label);
  return {
    maxCount,
    expectedFrameId,
    allowNonZeroStatus: readAllowNonZeroStatus(options),
    memory: safeOptionGet(options, 'memory'),
    idToSlot: readIdToSlotFromOptions(options),
  };
}

function assertNonNegativeInt(value, label) {
  if (!isSafeNonNegativeInt(value)) throw new RangeError(`${label}: expected non-negative integer, got ${typeof value === 'number' ? value : typeof value}`);
  return value + 0;
}

const MAX_SOA_CAPACITY = 0x40000000;

export function createResultSoA(options = {}) {
  let opts;
  if (typeof options === 'number') {
    if (!isSafeNonNegativeInt(options) || options > MAX_SOA_CAPACITY) {
      throw new RangeError(`createResultSoA capacity: expected non-negative integer <= ${MAX_SOA_CAPACITY}, got ${options}`);
    }
    opts = { capacity: options + 0 };
  } else if (!isPlainCreateOptions(options)) {
    throw new TypeError('createResultSoA options must be an object or a non-negative integer capacity');
  } else {
    opts = options === null || options === undefined ? {} : options;
  }
  const rawCapacity = safeOptionGet(opts, 'capacity');
  let capacity;
  if (rawCapacity === undefined) {
    capacity = 256;
  } else {
    if (!isSafeNonNegativeInt(rawCapacity) || rawCapacity > MAX_SOA_CAPACITY) {
      throw new RangeError(`createResultSoA capacity: expected non-negative integer <= ${MAX_SOA_CAPACITY}, got ${typeof rawCapacity === 'number' ? rawCapacity : typeof rawCapacity}`);
    }
    capacity = rawCapacity + 0;
  }
  const rawLineCapacity = safeOptionGet(opts, 'lineCapacity');
  let lineCapacity;
  if (rawLineCapacity === undefined) {
    lineCapacity = Math.max(4, capacity * 4);
    if (lineCapacity > MAX_SOA_CAPACITY) {
      throw new RangeError(`createResultSoA lineCapacity: expected non-negative integer <= ${MAX_SOA_CAPACITY}, got ${lineCapacity}`);
    }
  } else {
    if (!isSafeNonNegativeInt(rawLineCapacity) || rawLineCapacity > MAX_SOA_CAPACITY) {
      throw new RangeError(`createResultSoA lineCapacity: expected non-negative integer <= ${MAX_SOA_CAPACITY}, got ${typeof rawLineCapacity === 'number' ? rawLineCapacity : typeof rawLineCapacity}`);
    }
    lineCapacity = rawLineCapacity + 0;
  }
  const idToSlot = readIdToSlotForCreate(opts);
  return {
    capacity,
    lineCapacity,
    idToSlot,
    boxIds: new Uint32Array(capacity),
    boxFlags: new Uint8Array(capacity),
    boxRect: new Float32Array(capacity * 4),
    boxContent: new Float32Array(capacity * 4),
    boxDirtyStamp: new Uint32Array(capacity),
    lineNodeIds: new Uint32Array(capacity),
    lineNodeRev: new Uint32Array(capacity),
    lineDirtyStamp: new Uint32Array(capacity),
    nodeLineOffset: new Uint32Array(capacity),
    nodeLineCount: new Uint32Array(capacity),
    lineStart: new Uint32Array(lineCapacity),
    lineEnd: new Uint32Array(lineCapacity),
    lineX: new Float32Array(lineCapacity),
    lineWidth: new Float32Array(lineCapacity),
    lineBaseline: new Float32Array(lineCapacity),
    removedIds: new Uint32Array(capacity),
    removedSlots: new Uint32Array(capacity),
    stats: new Uint32Array(8),
    frameStamp: 0,
    frameId: 0,
    status: 0,
    flags: 0,
    fullSnapshot: false,
    boxCount: 0,
    lineGroupCount: 0,
    lineCount: 0,
    removedCount: 0,
  };
}

function readTypedArrayLength(arr, name, label) {
  let length;
  let bytesPerElement;
  try {
    length = arr.length;
  } catch {
    throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
  }
  try {
    bytesPerElement = arr.BYTES_PER_ELEMENT;
  } catch {
    throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
  }
  if (!isSafeNonNegativeInt(length) || !isSafeNonNegativeInt(bytesPerElement)) {
    throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
  }
  return length;
}

function assertSoA(soa, label) {
  if (!soa || (typeof soa !== 'object' && typeof soa !== 'function')) throw new TypeError(`${label}: soa must be an object (use createResultSoA())`);
  const requiredArrays = [
    'boxIds', 'boxFlags', 'boxRect', 'boxContent',
    'lineNodeIds', 'lineNodeRev', 'nodeLineOffset', 'nodeLineCount',
    'lineStart', 'lineEnd', 'lineX', 'lineWidth',
    'lineBaseline', 'removedIds',
  ];
  const lengths = {};
  for (const name of requiredArrays) {
    let arr;
    try {
      arr = soa[name];
    } catch {
      throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
    }
    if (!arr || (typeof arr !== 'object' && typeof arr !== 'function')) {
      throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
    }
    lengths[name] = readTypedArrayLength(arr, name, label);
  }
  const rawCapacity = readState(soa, 'capacity', label);
  const capacityValue = rawCapacity === undefined ? lengths.boxIds : rawCapacity;
  if (!isSafeNonNegativeInt(capacityValue)) {
    throw new RangeError(`${label} soa.capacity: expected non-negative integer, got ${typeof capacityValue === 'number' ? capacityValue : typeof capacityValue}`);
  }
  const capacity = capacityValue + 0;
  const rawLineCapacity = readState(soa, 'lineCapacity', label);
  const lineCapacityValue = rawLineCapacity === undefined ? lengths.lineStart : rawLineCapacity;
  if (!isSafeNonNegativeInt(lineCapacityValue)) {
    throw new RangeError(`${label} soa.lineCapacity: expected non-negative integer, got ${typeof lineCapacityValue === 'number' ? lineCapacityValue : typeof lineCapacityValue}`);
  }
  const lineCapacity = lineCapacityValue + 0;
  const minLengths = [
    ['boxIds', capacity], ['boxFlags', capacity], ['boxRect', capacity * 4], ['boxContent', capacity * 4],
    ['lineNodeIds', capacity], ['lineNodeRev', capacity], ['nodeLineOffset', capacity], ['nodeLineCount', capacity],
    ['removedIds', capacity], ['lineStart', lineCapacity], ['lineEnd', lineCapacity], ['lineX', lineCapacity],
    ['lineWidth', lineCapacity], ['lineBaseline', lineCapacity],
  ];
  for (const [name, min] of minLengths) {
    const len = lengths[name];
    if (!Number.isSafeInteger(min) || len < min) {
      throw new RangeError(`${label}: soa.${name} length ${len} < required ${min}`);
    }
  }
  for (const [name, min] of [['boxDirtyStamp', capacity], ['lineDirtyStamp', capacity], ['removedSlots', capacity]]) {
    let arr;
    try {
      arr = soa[name];
    } catch {
      throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
    }
    if (arr !== undefined && arr !== null) {
      let len;
      try {
        len = arr.length;
      } catch {
        throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
      }
      if (!isSafeNonNegativeInt(len) || len < min) {
        throw new RangeError(`${label}: soa.${name} length must be >= ${min}`);
      }
    }
  }
  let statsArr;
  try {
    statsArr = soa.stats;
  } catch {
    throw new TypeError(`${label}: soa.stats must be a preallocated typed array (use createResultSoA())`);
  }
  if (statsArr === undefined || statsArr === null) {
    throw new TypeError(`${label}: soa.stats must be a preallocated typed array (use createResultSoA())`);
  }
  let statsLength;
  try {
    statsLength = statsArr.length;
  } catch {
    throw new TypeError(`${label}: soa.stats must be a preallocated typed array (use createResultSoA())`);
  }
  if (!isSafeNonNegativeInt(statsLength) || statsLength < 8) {
    throw new RangeError(`${label}: soa.stats length must be >= 8`);
  }
  const idToSlot = readIdToSlotFromSoa(soa, label);
  return { capacity, lineCapacity, idToSlot };
}

function parseAndScan(source, byteLengthOrSoa, soaOrOptions, maybeOptions, label, withSoA) {
  const resolved = resolveView(source, byteLengthOrSoa, soaOrOptions, maybeOptions, label);
  const options = normalizeOptions(resolved.options, label);
  let soaMeta = null;
  if (withSoA) {
    soaMeta = assertSoA(resolved.soa, label);
    if (options.idToSlot !== undefined && options.idToSlot !== null) {
      validateIdToSlotLength(options.idToSlot, label);
      soaMeta = { ...soaMeta, idToSlot: options.idToSlot };
    }
  }
  const scanner = new Scanner(resolved.view, resolved.byteLength, label);
  const header = parseHeader(scanner, options, label);
  const counts = scanSections(scanner, header, withSoA ? soaMeta : null, options);
  return { view: resolved.view, byteLength: resolved.byteLength, soa: resolved.soa, options, header, counts, soaMeta };
}

function writeSoASections(view, header, soa, soaMeta, counts, options) {
  const capacity = soaMeta.capacity;
  const lineCapacity = soaMeta.lineCapacity;
  const idToSlot = soaMeta.idToSlot;
  let pos = header.endPos;
  const currentStamp = safeReadProp(soa, 'frameStamp');
  let nextStamp = 1;
  if (typeof currentStamp === 'number' && Number.isSafeInteger(currentStamp) && currentStamp >= 0) {
    nextStamp = ((currentStamp >>> 0) + 1) >>> 0 || 1;
  }
  assertSoaMetaWritable(soa);
  assertSoaStatsWritable(soa.stats);
  assertSoaSectionsWritable(soa, counts);
  for (let i = 0; i < 8; i += 1) soa.stats[i] = header.stats[i];
  soa.frameId = header.frameId;
  soa.status = header.status;
  soa.flags = header.flags;
  soa.fullSnapshot = header.fullSnapshot;

  if (header.status !== LKO2_STATUS_OK) {
    soa.boxCount = 0;
    soa.lineGroupCount = 0;
    soa.lineCount = 0;
    soa.removedCount = 0;
    return;
  }

  const frameStamp = nextStamp;
  soa.frameStamp = frameStamp;
  const dirtyStamp = soa.boxDirtyStamp;
  const lineDirtyStamp = soa.lineDirtyStamp;
  const removedSlots = soa.removedSlots;
  const boxIds = soa.boxIds;
  const boxFlags = soa.boxFlags;
  const boxRect = soa.boxRect;
  const boxContent = soa.boxContent;
  const lineNodeIds = soa.lineNodeIds;
  const lineNodeRev = soa.lineNodeRev;
  const nodeLineOffset = soa.nodeLineOffset;
  const nodeLineCount = soa.nodeLineCount;
  const lineStart = soa.lineStart;
  const lineEnd = soa.lineEnd;
  const lineX = soa.lineX;
  const lineWidth = soa.lineWidth;
  const lineBaseline = soa.lineBaseline;
  const removedIds = soa.removedIds;

  const fail = (code, message) => {
    throw new Lko2DecodeError(`readResultToSoA: ${message}`, { code, offset: pos, byteLength: view.byteLength });
  };
  const need = (count) => {
    if (pos + count > view.byteLength) fail('TRUNCATED', `truncated while writing SoA at byte ${pos}`);
  };
  const readU8 = () => { need(1); return view.getUint8(pos++); };
  const readU32 = () => { need(4); const v = view.getUint32(pos, true); pos += 4; return v; };
  const readF32 = () => { need(4); const v = view.getFloat32(pos, true); pos += 4; return v; };
  const readVarint = () => {
    let value = 0;
    let multiplier = 1;
    for (let index = 0; index < 5; index += 1) {
      need(1);
      const byte = view.getUint8(pos);
      pos += 1;
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return value >>> 0;
      multiplier *= 128;
    }
    fail('VARINT_UNTERMINATED', `unterminated varint at byte ${pos}`);
  };

  if (!header.fullSnapshot) {
    const removedCount = readVarint();
    for (let i = 0; i < removedCount; i += 1) {
      const id = readVarint();
      removedIds[i] = id;
      if (removedSlots) {
        if (idToSlot) {
          let mapLen;
          try {
            mapLen = idToSlot.length;
          } catch {
            throw new TypeError('readResultToSoA: idToSlot must be Uint32Array-like or null');
          }
          if (!isSafeNonNegativeInt(mapLen)) {
            throw new TypeError('readResultToSoA: idToSlot must be Uint32Array-like or null');
          }
          if (id < mapLen) {
            let mapped;
            try {
              mapped = idToSlot[id];
            } catch {
              throw new TypeError(`readResultToSoA: idToSlot[${id}] must be a u32 integer mapping`);
            }
            if (typeof mapped !== 'number' || !Number.isInteger(mapped) || mapped < 0 || mapped > 0xffffffff) {
              throw new TypeError(`readResultToSoA: idToSlot[${id}] must be a u32 integer mapping (value = slot + 1, 0 = none)`);
            }
            removedSlots[i] = mapped === 0 ? 0xffffffff : mapped - 1;
          } else {
            removedSlots[i] = 0xffffffff;
          }
        } else {
          removedSlots[i] = 0xffffffff;
        }
      }
    }
  }

  const boxCount = readVarint();
  for (let i = 0; i < boxCount; i += 1) {
    const id = readVarint();
    const flags = readU8();
    const slot = idToSlot ? readMappedSlot(idToSlot, id, capacity, 'readResultToSoA') : i;
    boxIds[slot] = id;
    boxFlags[slot] = flags;
    const base = slot * 4;
    boxRect[base] = readF32();
    boxRect[base + 1] = readF32();
    boxRect[base + 2] = readF32();
    boxRect[base + 3] = readF32();
    boxContent[base] = readF32();
    boxContent[base + 1] = readF32();
    boxContent[base + 2] = readF32();
    boxContent[base + 3] = readF32();
    if (dirtyStamp) dirtyStamp[slot] = frameStamp;
  }

  const lineGroupCount = readVarint();
  let lineCursor = 0;
  for (let i = 0; i < lineGroupCount; i += 1) {
    const id = readVarint();
    const rev = readU32();
    const count = readVarint();
    const slot = idToSlot ? readMappedSlot(idToSlot, id, capacity, 'readResultToSoA') : i;
    lineNodeIds[slot] = id;
    lineNodeRev[slot] = rev;
    nodeLineOffset[slot] = lineCursor;
    nodeLineCount[slot] = count;
    if (lineDirtyStamp) lineDirtyStamp[slot] = frameStamp;
    for (let j = 0; j < count; j += 1) {
      lineStart[lineCursor] = readVarint();
      lineEnd[lineCursor] = readVarint();
      lineX[lineCursor] = readF32();
      lineWidth[lineCursor] = readF32();
      lineBaseline[lineCursor] = readF32();
      lineCursor += 1;
    }
  }
  if (pos !== view.byteLength) fail('TRAILING_BYTES', `trailing ${view.byteLength - pos} byte(s)`);
  soa.boxCount = counts.boxCount;
  soa.lineGroupCount = counts.lineGroupCount;
  soa.lineCount = counts.lineCount;
  soa.removedCount = counts.removedCount;
}

function throwForStatus(header, label) {
  throw new Lko2DecodeError(
    `${label}: LKO2 status=${header.status} (${statusName(header.status)}) for frame_id=${header.frameId}`,
    {
      code: 'NONZERO_STATUS',
      status: header.status,
      frameId: header.frameId,
      stats: statsFromArray(header.stats),
    },
  );
}

export function peekLko2Header(source, byteLengthOrOptions, maybeOptions) {
  const label = 'peekLko2Header';
  let resolved;
  if (typeof source === 'number') {
    resolved = resolveView(source, byteLengthOrOptions, undefined, maybeOptions, label);
  } else if (isSafeNonNegativeInt(byteLengthOrOptions)) {
    resolved = resolveView(source, byteLengthOrOptions, undefined, maybeOptions, label);
  } else if (byteLengthOrOptions === undefined || byteLengthOrOptions === null) {
    resolved = resolveView(source, undefined, undefined, byteLengthOrOptions, label);
  } else if (typeof byteLengthOrOptions === 'object' || typeof byteLengthOrOptions === 'function') {
    resolved = resolveView(source, undefined, undefined, byteLengthOrOptions, label);
  } else if (
    typeof byteLengthOrOptions === 'number'
    || typeof byteLengthOrOptions === 'string'
    || typeof byteLengthOrOptions === 'bigint'
    || typeof byteLengthOrOptions === 'symbol'
    || typeof byteLengthOrOptions === 'boolean'
  ) {
    throw new TypeError(`${label}: byteLength must be a non-negative safe integer`);
  } else {
    resolved = resolveView(source, undefined, undefined, byteLengthOrOptions, label);
  }
  const options = normalizeOptions(resolved.options, label);
  const scanner = new Scanner(resolved.view, resolved.byteLength, label);
  const header = parseHeader(scanner, options, label);
  return {
    status: header.status,
    frameId: header.frameId,
    flags: header.flags,
    fullSnapshot: header.fullSnapshot,
    stats: statsFromArray(header.stats),
    headerEnd: header.endPos,
  };
}

export function readResultToSoA(source, byteLengthOrSoa, soaOrOptions, maybeOptions) {
  const parsed = parseAndScan(source, byteLengthOrSoa, soaOrOptions, maybeOptions, 'readResultToSoA', true);
  const { view, soa, options, header, counts, soaMeta } = parsed;
  if (header.status !== LKO2_STATUS_OK && !options.allowNonZeroStatus) {
    throwForStatus(header, 'readResultToSoA');
  }
  writeSoASections(view, header, soa, soaMeta, counts, options);
  return {
    status: header.status,
    frameId: header.frameId,
    flags: header.flags,
    fullSnapshot: header.fullSnapshot,
    frameStamp: soa.frameStamp,
    removedCount: counts.removedCount,
    boxCount: counts.boxCount,
    lineGroupCount: counts.lineGroupCount,
    lineCount: counts.lineCount,
    stats: statsFromArray(header.stats),
  };
}

export function decodeLko2(source, options = {}) {
  const parsed = parseAndScan(source, undefined, undefined, options, 'decodeLko2', false);
  const { view, options: opts, header, counts } = parsed;
  if (header.status !== LKO2_STATUS_OK && !opts.allowNonZeroStatus) {
    throwForStatus(header, 'decodeLko2');
  }
  const result = {
    status: header.status,
    frameId: header.frameId,
    flags: header.flags,
    fullSnapshot: header.fullSnapshot,
    stats: statsFromArray(header.stats),
    removedCount: 0,
    boxCount: 0,
    lineGroupCount: 0,
    lineCount: 0,
    removedIds: [],
    boxes: [],
    lines: [],
  };
  if (header.status !== LKO2_STATUS_OK) return result;

  const scanner = new Scanner(view, view.byteLength, 'decodeLko2', header.endPos);
  if (!header.fullSnapshot) {
    const removedCount = scanner.count('removed', opts.maxCount);
    for (let i = 0; i < removedCount; i += 1) result.removedIds.push(scanner.varint(`removed[${i}]`));
  }
  const boxCount = scanner.count('box', opts.maxCount);
  for (let i = 0; i < boxCount; i += 1) {
    const id = scanner.varint(`box[${i}].node_id`);
    const flags = scanner.u8(`box[${i}].flags`);
    const rect = [scanner.f32('box.rect.x'), scanner.f32('box.rect.y'), scanner.f32('box.rect.w'), scanner.f32('box.rect.h')];
    const content = [scanner.f32('box.content.x'), scanner.f32('box.content.y'), scanner.f32('box.content.w'), scanner.f32('box.content.h')];
    result.boxes.push({ id, flags, rect, content });
  }
  const lineGroupCount = scanner.count('line group', opts.maxCount);
  for (let i = 0; i < lineGroupCount; i += 1) {
    const id = scanner.varint(`line[${i}].node_id`);
    const rev = scanner.u32(`line[${i}].lines_rev`);
    const count = scanner.count(`line[${i}].lines`, opts.maxCount);
    const items = new Array(count);
    for (let j = 0; j < count; j += 1) {
      const start = scanner.varint(`line[${i}][${j}].start`);
      const end = scanner.varint(`line[${i}][${j}].end`);
      const x = scanner.f32(`line[${i}][${j}].x`);
      const width = scanner.f32(`line[${i}][${j}].width`);
      const baseline = scanner.f32(`line[${i}][${j}].baseline`);
      items[j] = { start, end, x, width, baseline };
    }
    result.lines.push({ id, rev, lines: items });
  }
  if (scanner.pos !== scanner.length) {
    scanner.error('TRAILING_BYTES', `trailing ${scanner.length - scanner.pos} byte(s) after LKO2 frame`);
  }
  result.removedCount = counts.removedCount;
  result.boxCount = counts.boxCount;
  result.lineGroupCount = counts.lineGroupCount;
  result.lineCount = counts.lineCount;
  return result;
}
