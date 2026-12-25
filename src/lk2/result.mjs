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

export class Lko2DecodeError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'Lko2DecodeError';
    this.code = info.code || 'LKO2_DECODE_ERROR';
    if (info.offset !== undefined) this.offset = info.offset;
    if (info.byteLength !== undefined) this.byteLength = info.byteLength;
    if (info.status !== undefined) this.status = info.status;
    if (info.frameId !== undefined) this.frameId = info.frameId;
    if (info.stats !== undefined) this.stats = info.stats;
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
  if (options.expectedFrameId !== undefined) {
    if (!Number.isInteger(options.expectedFrameId) || options.expectedFrameId < 0 || options.expectedFrameId > 0xffffffff) {
      throw new TypeError(`${label}: expectedFrameId must be a u32 integer`);
    }
    if (frameId !== options.expectedFrameId) {
      throw new Lko2DecodeError(`${label}: frame_id mismatch: result has ${frameId}, expected ${options.expectedFrameId}`, {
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
      if (id >= idToSlot.length) {
        scanner.error('ID_UNMAPPED', `${what}: node id ${id} out of SoA idToSlot range (length=${idToSlot.length})`);
      }
      const mapped = idToSlot[id];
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
    if (!Number.isInteger(source) || source < 0) throw new RangeError(`${label}: result pointer must be a non-negative integer, got ${source}`);
    if (!Number.isInteger(byteLength) || byteLength < 0) throw new RangeError(`${label}: byteLength must be a non-negative integer, got ${byteLength}`);
    let memory = options.memory || (soa && soa.memory);
    if (!memory && options && options.buffer && typeof options.buffer.byteLength === 'number') memory = options;
    const buffer = memory && memory.buffer;
    if (!buffer || typeof buffer.byteLength !== 'number') {
      throw new TypeError(`${label}: pointer input requires options.memory (WebAssembly.Memory)`);
    }
    if (source + byteLength > buffer.byteLength) {
      throw new RangeError(`${label}: result range [${source}, ${source + byteLength}) exceeds wasm memory (${buffer.byteLength})`);
    }
    view = new DataView(buffer, source, byteLength);
    return { view, byteLength, soa, options };
  }
  let bytes = asUint8Array(source);
  let soa;
  if (byteLengthOrSoa !== null && typeof byteLengthOrSoa === 'object' && !ArrayBuffer.isView(byteLengthOrSoa)) {
    soa = byteLengthOrSoa;
    options = soaOrOptions || {};
    byteLength = bytes.byteLength;
  } else {
    byteLength = byteLengthOrSoa === undefined ? bytes.byteLength : byteLengthOrSoa;
    soa = soaOrOptions;
    options = maybeOptions || {};
    if (!Number.isInteger(byteLength) || byteLength < 0) throw new RangeError(`${label}: byteLength must be a non-negative integer, got ${byteLength}`);
    if (byteLength > bytes.byteLength) {
      throw new RangeError(`${label}: byteLength ${byteLength} exceeds source length ${bytes.byteLength}`);
    }
  }
  if (bytes.byteOffset + byteLength > bytes.byteLength) {
    throw new RangeError(`${label}: byte range exceeds source buffer`);
  }
  view = new DataView(bytes.buffer, bytes.byteOffset, byteLength);
  return { view, byteLength, soa, options };
}

function normalizeOptions(options) {
  const opts = options || {};
  const maxCount = opts.maxCount === undefined ? MAX_RESULT_COUNT : opts.maxCount;
  if (!Number.isInteger(maxCount) || maxCount < 0) throw new TypeError('maxCount must be a non-negative integer');
  return {
    maxCount,
    expectedFrameId: opts.expectedFrameId,
    allowNonZeroStatus: opts.allowNonZeroStatus === true,
    memory: opts.memory,
    idToSlot: opts.idToSlot,
  };
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${label}: expected non-negative integer, got ${value}`);
  return value;
}

export function createResultSoA(options = {}) {
  const opts = typeof options === 'number' ? { capacity: options } : (options || {});
  const capacity = opts.capacity === undefined ? 256 : assertNonNegativeInt(opts.capacity, 'createResultSoA capacity');
  const lineCapacity = opts.lineCapacity === undefined
    ? Math.max(4, capacity * 4)
    : assertNonNegativeInt(opts.lineCapacity, 'createResultSoA lineCapacity');
  const idToSlot = opts.idToSlot === undefined || opts.idToSlot === null ? null : opts.idToSlot;
  if (idToSlot !== null && typeof idToSlot.length !== 'number') {
    throw new TypeError('createResultSoA idToSlot: expected Uint32Array-like mapping (value = slot + 1, 0 = none)');
  }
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

function assertSoA(soa, label) {
  if (!soa || typeof soa !== 'object') throw new TypeError(`${label}: soa must be an object (use createResultSoA())`);
  const requiredArrays = [
    ['boxIds', 'Uint32Array'], ['boxFlags', 'Uint8Array'], ['boxRect', 'Float32Array'], ['boxContent', 'Float32Array'],
    ['lineNodeIds', 'Uint32Array'], ['lineNodeRev', 'Uint32Array'], ['nodeLineOffset', 'Uint32Array'], ['nodeLineCount', 'Uint32Array'],
    ['lineStart', 'Uint32Array'], ['lineEnd', 'Uint32Array'], ['lineX', 'Float32Array'], ['lineWidth', 'Float32Array'],
    ['lineBaseline', 'Float32Array'], ['removedIds', 'Uint32Array'],
  ];
  for (const [name] of requiredArrays) {
    const arr = soa[name];
    if (!arr || typeof arr.length !== 'number' || typeof arr.BYTES_PER_ELEMENT !== 'number') {
      throw new TypeError(`${label}: soa.${name} must be a preallocated typed array (use createResultSoA())`);
    }
  }
  const capacity = soa.capacity === undefined ? soa.boxIds.length : soa.capacity;
  const lineCapacity = soa.lineCapacity === undefined ? soa.lineStart.length : soa.lineCapacity;
  assertNonNegativeInt(capacity, `${label} soa.capacity`);
  assertNonNegativeInt(lineCapacity, `${label} soa.lineCapacity`);
  const minLengths = [
    ['boxIds', capacity], ['boxFlags', capacity], ['boxRect', capacity * 4], ['boxContent', capacity * 4],
    ['lineNodeIds', capacity], ['lineNodeRev', capacity], ['nodeLineOffset', capacity], ['nodeLineCount', capacity],
    ['removedIds', capacity], ['lineStart', lineCapacity], ['lineEnd', lineCapacity], ['lineX', lineCapacity],
    ['lineWidth', lineCapacity], ['lineBaseline', lineCapacity],
  ];
  for (const [name, min] of minLengths) {
    if (soa[name].length < min) {
      throw new RangeError(`${label}: soa.${name} length ${soa[name].length} < required ${min}`);
    }
  }
  for (const [name, min] of [['boxDirtyStamp', capacity], ['lineDirtyStamp', capacity], ['removedSlots', capacity]]) {
    if (soa[name] !== undefined && soa[name] !== null) {
      if (typeof soa[name].length !== 'number' || soa[name].length < min) {
        throw new RangeError(`${label}: soa.${name} length must be >= ${min}`);
      }
    }
  }
  if (soa.stats !== undefined && soa.stats !== null && (typeof soa.stats.length !== 'number' || soa.stats.length < 8)) {
    throw new RangeError(`${label}: soa.stats length must be >= 8`);
  }
  const idToSlot = soa.idToSlot === undefined ? null : soa.idToSlot;
  if (idToSlot !== null && typeof idToSlot.length !== 'number') {
    throw new TypeError(`${label}: soa.idToSlot must be Uint32Array-like or null`);
  }
  return { capacity, lineCapacity, idToSlot };
}

function parseAndScan(source, byteLengthOrSoa, soaOrOptions, maybeOptions, label, withSoA) {
  const resolved = resolveView(source, byteLengthOrSoa, soaOrOptions, maybeOptions, label);
  const options = normalizeOptions(resolved.options);
  let soaMeta = null;
  if (withSoA) {
    soaMeta = assertSoA(resolved.soa, label);
    if (options.idToSlot !== undefined && options.idToSlot !== null) soaMeta = { ...soaMeta, idToSlot: options.idToSlot };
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

  const frameStamp = ((soa.frameStamp >>> 0) + 1) >>> 0 || 1;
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
      if (removedSlots) removedSlots[i] = idToSlot && id < idToSlot.length && idToSlot[id] !== 0 ? idToSlot[id] - 1 : 0xffffffff;
    }
  }

  const boxCount = readVarint();
  for (let i = 0; i < boxCount; i += 1) {
    const id = readVarint();
    const flags = readU8();
    const slot = idToSlot ? idToSlot[id] - 1 : i;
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
    const slot = idToSlot ? idToSlot[id] - 1 : i;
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
  const resolved = typeof source === 'number'
    ? resolveView(source, byteLengthOrOptions, undefined, maybeOptions, label)
    : resolveView(source, undefined, undefined, byteLengthOrOptions, label);
  const options = normalizeOptions(resolved.options);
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
