import { asUint8Array, writeVarint5At } from '../ir/bytes.mjs';
import { ROOT_SENTINEL, VARINT_SLOT_BYTES, patchNodeIds } from '../ir/lk2-patch.mjs';

export const MAX_NODE_ID = ROOT_SENTINEL - 1;
export const DEFAULT_NODE_ID_ALIGN = 1;
export const DEFAULT_NODE_ID_BLOCK_SIZE = 256;

function describeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return 'symbol';
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'number' && Object.is(value, -0)) return '-0';
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    return typeof value;
  } catch {
    return typeof value;
  }
}

function readOwnField(source, key) {
  let descriptor;
  try {
    descriptor = Object.getOwnPropertyDescriptor(source, key);
  } catch {
    return { ok: false, present: true, value: undefined };
  }
  if (descriptor === undefined) return { ok: true, present: false, value: undefined };
  if ('value' in descriptor) return { ok: true, present: true, value: descriptor.value };
  if (typeof descriptor.get === 'function') {
    try {
      return { ok: true, present: true, value: descriptor.get.call(source) };
    } catch {
      return { ok: false, present: true, value: undefined };
    }
  }
  return { ok: true, present: true, value: undefined };
}

function readInheritedField(source, key) {
  try {
    return { ok: true, present: false, value: source[key] };
  } catch {
    return { ok: false, present: false, value: undefined };
  }
}

// Own descriptor wins whenever present — including an accessor that yields
// undefined — so the field is read exactly once and never re-invoked through
// the prototype fallback. Only an absent own descriptor falls back to a
// single inherited `source[key]` read (prototype/class accessors, proxy
// get traps), matching ordinary property lookup on the original module.
function readChainField(source, key) {
  const own = readOwnField(source, key);
  if (!own.ok || own.present) return own;
  return readInheritedField(source, key);
}

function readOptionField(source, key, label) {
  const field = readChainField(source, key);
  if (!field.ok) {
    throw new TypeError(`${label}: ${key} could not be read`);
  }
  return field.value;
}

// Presence check across the prototype chain, descriptor-based so trap
// errors propagate to the caller (which fails closed) instead of being
// swallowed. Depth-capped so pathological chains stay cheap.
function hasChainField(source, key) {
  let cursor = source;
  for (let depth = 0; depth < 1000; depth += 1) {
    if (cursor === null) return false;
    if (Object.getOwnPropertyDescriptor(cursor, key) !== undefined) return true;
    cursor = Object.getPrototypeOf(cursor);
  }
  throw new TypeError('prototype chain too deep');
}

function readErrorInfo(info, key) {
  if (info === null || (typeof info !== 'object' && typeof info !== 'function')) return undefined;
  try {
    return info[key];
  } catch {
    return undefined;
  }
}

export class NodeIdRangeExhaustedError extends RangeError {
  constructor(message, info = {}) {
    super(message);
    this.name = 'NodeIdRangeExhaustedError';
    this.code = 'NODE_ID_RANGE_EXHAUSTED';
    this.nodeCount = readErrorInfo(info, 'nodeCount');
    this.alignTo = readErrorInfo(info, 'alignTo');
    this.availableSpan = readErrorInfo(info, 'availableSpan');
  }
}

export class StaleBlockError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'StaleBlockError';
    this.code = 'STALE_NODE_BLOCK';
    const baseId = readErrorInfo(info, 'baseId');
    if (baseId !== undefined) this.baseId = baseId;
  }
}

function alignUp(value, align) {
  const rem = value % align;
  if (rem === 0) return value;
  const out = value + (align - rem);
  return Number.isSafeInteger(out) ? out : Infinity;
}

function normalizePositiveInt(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${describeValue(value)}`);
  }
  return value;
}

function isValidOwnerId(ownerId) {
  if (typeof ownerId === 'string') return ownerId.length > 0;
  return Number.isSafeInteger(ownerId) && ownerId >= 0;
}

function assertOwnerId(ownerId, label) {
  if (!isValidOwnerId(ownerId)) {
    throw new TypeError(`${label}: ownerId must be a non-empty string or a non-negative safe integer, got ${describeValue(ownerId)}`);
  }
  return ownerId;
}

const HANDLE_BRAND = Symbol('lk2-pool.nodeIdHandle');
const SNAPSHOT_TOKEN = Symbol('lk2-pool.nodeIdSnapshot');
const SNAPSHOT_OWNER = Symbol('lk2-pool.nodeIdSnapshotOwner');

function snapshotOfRecord(record, allocator) {
  const snapshot = {
    ownerId: record.ownerId,
    baseId: record.baseId,
    nodeCount: record.nodeCount,
    span: record.span,
    alignTo: record.alignTo,
  };
  Object.defineProperty(snapshot, SNAPSHOT_TOKEN, { value: record._snapshotToken, enumerable: false });
  Object.defineProperty(snapshot, SNAPSHOT_OWNER, { value: allocator, enumerable: false });
  return Object.freeze(snapshot);
}

function makeHandle(ownerId, baseId, nodeCount, span, alignTo, record, allocator) {
  const endId = baseId + span - 1;
  const idLimit = baseId + nodeCount;
  const handle = {
    ownerId,
    baseId,
    nodeCount,
    span,
    alignTo,
    endId,
    endExclusive: baseId + span,
    lastUsedId: idLimit - 1,
    nodeIds: Object.freeze(Array.from({ length: nodeCount }, (_, i) => baseId + i)),
    [Symbol.iterator]() {
      let value = baseId;
      const limit = idLimit;
      return {
        next() {
          if (value < limit) return { value: value++, done: false };
          return { value: undefined, done: true };
        },
      };
    },
    valueOf() { return baseId; },
    toString() { return String(baseId); },
  };
  Object.defineProperty(handle, HANDLE_BRAND, { value: true, enumerable: false });
  Object.defineProperty(handle, '_owner', { value: allocator, enumerable: false });
  Object.defineProperty(handle, '_record', { value: record, enumerable: false });
  return Object.freeze(handle);
}

function isHandleLike(value) {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value[HANDLE_BRAND] === true;
  } catch {
    return false;
  }
}

function isPlainOptionsObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
  } catch {
    return false;
  }
  let tag;
  try {
    tag = Object.prototype.toString.call(value);
  } catch {
    return false;
  }
  return tag === '[object Object]';
}

export class NodeIdAllocator {
  constructor(options = {}) {
    if (!isPlainOptionsObject(options)) {
      throw new TypeError('createNodeIdAllocator: options must be an object');
    }
    const alignRaw = readOptionField(options, 'alignTo', 'createNodeIdAllocator');
    const alignTo = alignRaw === undefined ? DEFAULT_NODE_ID_ALIGN : alignRaw;
    normalizePositiveInt(alignTo, 'alignTo', 1, MAX_NODE_ID);

    const minRaw = readOptionField(options, 'minBaseId', 'createNodeIdAllocator');
    const minBaseId = minRaw === undefined ? 1 : minRaw;
    normalizePositiveInt(minBaseId, 'minBaseId', 1, MAX_NODE_ID);
    const firstBaseId = alignUp(minBaseId, alignTo);

    const maxRaw = readOptionField(options, 'maxNodeId', 'createNodeIdAllocator');
    let maxNodeId;
    if (maxRaw !== undefined) {
      maxNodeId = maxRaw;
    } else {
      const baseRaw = readOptionField(options, 'maxNodeBaseId', 'createNodeIdAllocator');
      maxNodeId = baseRaw === undefined ? MAX_NODE_ID : baseRaw;
    }
    normalizePositiveInt(maxNodeId, 'maxNodeId', 1, MAX_NODE_ID);
    if (minBaseId > maxNodeId) {
      throw new RangeError(`createNodeIdAllocator: minBaseId ${minBaseId} exceeds maxNodeId ${maxNodeId}`);
    }

    this._alignTo = alignTo;
    this._minBaseId = minBaseId;
    this._firstBaseId = firstBaseId;
    this._maxNodeId = maxNodeId;
    this._endExclusive = maxNodeId + 1;
    const defaultRaw = readOptionField(options, 'defaultBlockSize', 'createNodeIdAllocator');
    this._defaultBlockSize = defaultRaw === undefined ? 0 : defaultRaw;
    if (!Number.isInteger(this._defaultBlockSize) || this._defaultBlockSize < 0) {
      throw new RangeError(`createNodeIdAllocator: defaultBlockSize must be a non-negative integer, got ${describeValue(this._defaultBlockSize)}`);
    }
    if (this._defaultBlockSize > 0) {
      normalizePositiveInt(this._defaultBlockSize, 'defaultBlockSize', 1, maxNodeId);
    }

    if (firstBaseId > maxNodeId) {
      throw new RangeError(`createNodeIdAllocator: aligned minBaseId ${firstBaseId} exceeds maxNodeId ${maxNodeId}`);
    }

    this._free = [{ start: firstBaseId, end: this._endExclusive }];
    this._blocks = new Map();
    this._sortedBases = [];
    this._snapshotSeq = 0;
  }

  get alignTo() { return this._alignTo; }
  get minBaseId() { return this._minBaseId; }
  get maxNodeId() { return this._maxNodeId; }
  get endExclusive() { return this._endExclusive; }
  get activeBlockCount() { return this._blocks.size; }
  get freeRangeCount() { return this._free.length; }

  get freeNodeCount() {
    let total = 0;
    for (const range of this._free) total += range.end - range.start;
    return total;
  }

  get allocatedSpanCount() {
    let total = 0;
    for (const block of this._blocks.values()) total += block.span;
    return total;
  }

  allocateBlock(ownerId, nodeCount, options = {}) {
    assertOwnerId(ownerId, 'allocateBlock');
    if (nodeCount === undefined) {
      if (this._defaultBlockSize > 0) nodeCount = this._defaultBlockSize;
      else throw new TypeError('allocateBlock: nodeCount is required (or set defaultBlockSize)');
    }
    normalizePositiveInt(nodeCount, 'allocateBlock.nodeCount', 1, this._maxNodeId);

    let alignTo = this._alignTo;
    let exactSpan = false;
    if (typeof options === 'number') {
      alignTo = options;
    } else if (options === undefined) {
      // use pool defaults
    } else if (options !== null && typeof options === 'object') {
      let isArray = false;
      try {
        isArray = Array.isArray(options);
      } catch {
        isArray = false;
      }
      if (isArray) {
        throw new TypeError('allocateBlock: options must be an object or alignTo integer');
      }
      const optAlign = readOptionField(options, 'alignTo', 'allocateBlock');
      if (optAlign !== undefined) alignTo = optAlign;
      const optExact = readOptionField(options, 'exactSpan', 'allocateBlock');
      exactSpan = optExact === true;
    } else {
      throw new TypeError('allocateBlock: options must be an object or alignTo integer');
    }
    normalizePositiveInt(alignTo, 'allocateBlock.alignTo', this._alignTo, this._maxNodeId);
    if (alignTo % this._alignTo !== 0) {
      throw new RangeError(`allocateBlock: alignTo ${alignTo} must be a multiple of pool alignTo ${this._alignTo}`);
    }

    const span = exactSpan ? nodeCount : alignUp(nodeCount, alignTo);
    if (!Number.isSafeInteger(span) || span <= 0 || span > this._endExclusive) {
      throw new NodeIdRangeExhaustedError(`allocateBlock: nodeCount=${nodeCount} exceeds namespace capacity`, {
        nodeCount, alignTo, availableSpan: this.freeNodeCount,
      });
    }

    for (let i = 0; i < this._free.length; i += 1) {
      const range = this._free[i];
      const baseId = alignUp(range.start, alignTo);
      if (baseId < 1 || baseId % alignTo !== 0) continue;
      const limit = range.end - span;
      if (baseId > limit) continue;
      const nextFreeBase = baseId + span;
      if (nextFreeBase > this._endExclusive) continue;

      const replacements = [];
      if (range.start < baseId) replacements.push({ start: range.start, end: baseId });
      if (nextFreeBase < range.end) replacements.push({ start: nextFreeBase, end: range.end });
      this._free.splice(i, 1, ...replacements);

      this._snapshotSeq += 1;
      const record = { ownerId, baseId, nodeCount, span, alignTo, _snapshotToken: this._snapshotSeq };
      const handle = makeHandle(ownerId, baseId, nodeCount, span, alignTo, record, this);
      this._blocks.set(baseId, record);
      insertSorted(this._sortedBases, baseId);
      return handle;
    }

    throw new NodeIdRangeExhaustedError(
      `allocateBlock: insufficient contiguous NodeId space for nodeCount=${nodeCount} (span=${span}, alignTo=${alignTo})`,
      { nodeCount, alignTo, availableSpan: this.freeNodeCount },
    );
  }

  freeBlock(ownerIdOrHandle, baseIdArg) {
    let ownerId;
    let baseId;
    let handleIdentity = null;
    let ownerField = null;
    let baseField = null;
    if (
      typeof ownerIdOrHandle === 'object'
      && ownerIdOrHandle !== null
      && arguments.length > 1
    ) {
      throw new TypeError('freeBlock: pass either the handle object or positional owner/baseId arguments, not both');
    }
    if (typeof ownerIdOrHandle === 'object' && ownerIdOrHandle !== null) {
      ownerField = readChainField(ownerIdOrHandle, 'ownerId');
      baseField = readChainField(ownerIdOrHandle, 'baseId');
      if (!ownerField.ok || !baseField.ok) {
        throw new TypeError('freeBlock: handle fields could not be read');
      }
      ownerId = ownerField.value;
      baseId = baseField.value;
      if (isHandleLike(ownerIdOrHandle)) {
        handleIdentity = ownerIdOrHandle;
      } else {
        let hasShape = false;
        try {
          hasShape = hasChainField(ownerIdOrHandle, 'nodeCount')
            || hasChainField(ownerIdOrHandle, 'span')
            || hasChainField(ownerIdOrHandle, 'alignTo');
        } catch {
          throw new TypeError('freeBlock: handle fields could not be read');
        }
        if (hasShape) {
          handleIdentity = ownerIdOrHandle;
        }
      }
    } else {
      ownerId = ownerIdOrHandle;
      baseId = baseIdArg;
    }
    assertOwnerId(ownerId, 'freeBlock');
    if (!Number.isInteger(baseId) || baseId < 1 || baseId > this._maxNodeId) {
      throw new RangeError(`freeBlock: baseId must be an integer in [1, ${this._maxNodeId}], got ${describeValue(baseId)}`);
    }

    const record = this._blocks.get(baseId);
    if (!record || record.ownerId !== ownerId) {
      throw new StaleBlockError(`freeBlock: block [baseId=${baseId}] is not owned by owner ${describeValue(ownerId)} or was already freed`, { baseId });
    }
    if (handleIdentity !== null) {
      let identityOk = true;
      if (isHandleLike(handleIdentity)) {
        const ownerRec = readOwnField(handleIdentity, '_owner');
        const recField = readOwnField(handleIdentity, '_record');
        const f = {
          nodeCount: readChainField(handleIdentity, 'nodeCount'),
          span: readChainField(handleIdentity, 'span'),
          alignTo: readChainField(handleIdentity, 'alignTo'),
        };
        identityOk = ownerRec.ok && recField.ok
          && ownerRec.value === this
          && ownerField.ok && ownerField.value === record.ownerId
          && baseField.ok && baseField.value === record.baseId
          && f.nodeCount.ok && f.nodeCount.value === record.nodeCount
          && f.span.ok && f.span.value === record.span
          && f.alignTo.ok && f.alignTo.value === record.alignTo
          && recField.value === record;
      } else {
        const snapOwner = readOwnField(handleIdentity, SNAPSHOT_OWNER);
        const snapToken = readOwnField(handleIdentity, SNAPSHOT_TOKEN);
        const f = {
          nodeCount: readChainField(handleIdentity, 'nodeCount'),
          span: readChainField(handleIdentity, 'span'),
          alignTo: readChainField(handleIdentity, 'alignTo'),
        };
        identityOk = snapOwner.ok && snapToken.ok
          && snapOwner.value === this
          && ownerField.ok && ownerField.value === record.ownerId
          && baseField.ok && baseField.value === record.baseId
          && f.nodeCount.ok && f.nodeCount.value === record.nodeCount
          && f.span.ok && f.span.value === record.span
          && f.alignTo.ok && f.alignTo.value === record.alignTo
          && snapToken.value === record._snapshotToken;
        if (!identityOk) {
          // A snapshot minted by this allocator carries the token/owner
          // fields; without them the shape is hand-built and must not free.
          // (A plain descriptor-read failure also lands here and fails closed.)
        }
      }
      if (!identityOk) {
        throw new StaleBlockError(`freeBlock: handle [baseId=${baseId}] does not match the live block identity`, { baseId });
      }
    }

    this._blocks.delete(baseId);
    removeSorted(this._sortedBases, baseId);
    this._insertFreeRange(record.baseId, record.baseId + record.span);
    return { freed: true, baseId: record.baseId, span: record.span, freeRangeCount: this._free.length };
  }

  freeAll(ownerId) {
    assertOwnerId(ownerId, 'freeAll');
    const bases = [];
    for (const record of this._blocks.values()) {
      if (record.ownerId === ownerId) bases.push(record.baseId);
    }
    for (const baseId of bases) {
      const record = this._blocks.get(baseId);
      this._blocks.delete(baseId);
      removeSorted(this._sortedBases, baseId);
      this._insertFreeRange(record.baseId, record.baseId + record.span);
    }
    return bases.length;
  }

  _insertFreeRange(start, end) {
    let index = 0;
    while (index < this._free.length && this._free[index].start < start) index += 1;
    let newStart = start;
    let newEnd = end;
    if (index > 0 && this._free[index - 1].end >= start) {
      index -= 1;
      newStart = this._free[index].start;
      newEnd = Math.max(end, this._free[index].end);
      this._free.splice(index, 1);
    }
    while (index < this._free.length && this._free[index].start <= newEnd) {
      newEnd = Math.max(newEnd, this._free[index].end);
      this._free.splice(index, 1);
    }
    this._free.splice(index, 0, { start: newStart, end: newEnd });
  }

  owns(ownerId, nodeId) {
    assertOwnerId(ownerId, 'owns');
    if (typeof nodeId === 'object' && nodeId !== null) {
      const field = readChainField(nodeId, 'nodeId');
      if (!field.ok) return false;
      nodeId = field.value;
    }
    if (!Number.isInteger(nodeId) || nodeId < this._minBaseId || nodeId > this._maxNodeId) return false;
    const record = this._recordForNodeId(nodeId);
    return Boolean(record) && record.ownerId === ownerId && (nodeId - record.baseId) < record.nodeCount;
  }

  _recordForNodeId(nodeId) {
    const bases = this._sortedBases;
    let lo = 0;
    let hi = bases.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (bases[mid] <= nodeId) lo = mid + 1;
      else hi = mid - 1;
    }
    if (hi < 0) return null;
    return this._blocks.get(bases[hi]) || null;
  }

  ownsInBlock(ownerId, baseId, nodeId) {
    assertOwnerId(ownerId, 'ownsInBlock');
    const record = this._blocks.get(baseId);
    if (!record || record.ownerId !== ownerId) return false;
    return Number.isInteger(nodeId) && nodeId >= record.baseId && nodeId < record.baseId + record.nodeCount;
  }

  findBlock(nodeId) {
    if (!Number.isInteger(nodeId)) return null;
    const record = this._recordForNodeId(nodeId);
    if (!record || nodeId >= record.baseId + record.span) return null;
    return snapshotOfRecord(record, this);
  }

  blocksOf(ownerId) {
    assertOwnerId(ownerId, 'blocksOf');
    const out = [];
    for (const record of this._blocks.values()) {
      if (record.ownerId === ownerId) out.push(snapshotOfRecord(record, this));
    }
    out.sort((a, b) => a.baseId - b.baseId);
    return out;
  }

  listBlocks() {
    const out = [];
    for (const record of this._blocks.values()) out.push(snapshotOfRecord(record, this));
    out.sort((a, b) => a.baseId - b.baseId);
    return out;
  }

  freeRanges() {
    return this._free.map((range) => ({ start: range.start, end: range.end }));
  }

  stats() {
    return {
      alignTo: this._alignTo,
      minBaseId: this._minBaseId,
      maxNodeId: this._maxNodeId,
      capacity: this._endExclusive - this._firstBaseId,
      allocatedSpans: this.allocatedSpanCount,
      freeNodeCount: this.freeNodeCount,
      activeBlocks: this.activeBlockCount,
      freeRanges: this._free.length,
    };
  }
}

function insertSorted(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, value);
}

function removeSorted(arr, value) {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < value) lo = mid + 1;
    else if (arr[mid] > value) hi = mid - 1;
    else {
      arr.splice(mid, 1);
      return;
    }
  }
}

export function createNodeIdAllocator(options = {}) {
  return new NodeIdAllocator(options);
}

export function writeNodeIdsSlot(buf5, slotByteOffset, nodeId) {
  const bytes = asUint8Array(buf5);
  if (!Number.isInteger(nodeId) || nodeId < 0 || nodeId > 0xffffffff) {
    throw new RangeError(`writeNodeIdsSlot: nodeId must be an integer in [0, 4294967295], got ${describeValue(nodeId)}`);
  }
  if (!Number.isInteger(slotByteOffset) || slotByteOffset < 0 || slotByteOffset + 5 > bytes.byteLength) {
    throw new RangeError(`writeNodeIdsSlot: slotByteOffset ${describeValue(slotByteOffset)} out of bounds (byteLength=${bytes.byteLength})`);
  }
  writeVarint5At(bytes, slotByteOffset, nodeId);
  return buf5;
}

export { patchNodeIds, VARINT_SLOT_BYTES, ROOT_SENTINEL };
