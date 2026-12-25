import { asUint8Array, writeVarint5At } from '../ir/bytes.mjs';
import { ROOT_SENTINEL, VARINT_SLOT_BYTES, patchNodeIds } from '../ir/lk2-patch.mjs';

export const MAX_NODE_ID = ROOT_SENTINEL - 1;
export const DEFAULT_NODE_ID_ALIGN = 1;
export const DEFAULT_NODE_ID_BLOCK_SIZE = 256;

export class NodeIdRangeExhaustedError extends RangeError {
  constructor(message, info = {}) {
    super(message);
    this.name = 'NodeIdRangeExhaustedError';
    this.code = 'NODE_ID_RANGE_EXHAUSTED';
    this.nodeCount = info.nodeCount;
    this.alignTo = info.alignTo;
    this.availableSpan = info.availableSpan;
  }
}

export class StaleBlockError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'StaleBlockError';
    this.code = 'STALE_NODE_BLOCK';
    if (info.baseId !== undefined) this.baseId = info.baseId;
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
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

function isValidOwnerId(ownerId) {
  if (typeof ownerId === 'string') return ownerId.length > 0;
  return Number.isSafeInteger(ownerId) && ownerId >= 0;
}

function assertOwnerId(ownerId, label) {
  if (!isValidOwnerId(ownerId)) {
    throw new TypeError(`${label}: ownerId must be a non-empty string or a non-negative safe integer, got ${String(ownerId)}`);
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
  return snapshot;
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
  return typeof value === 'object' && value !== null && value[HANDLE_BRAND] === true;
}

export class NodeIdAllocator {
  constructor(options = {}) {
    if (
      options === null
      || typeof options !== 'object'
      || Array.isArray(options)
      || Object.prototype.toString.call(options) !== '[object Object]'
    ) {
      throw new TypeError('createNodeIdAllocator: options must be an object');
    }
    const alignTo = options.alignTo === undefined ? DEFAULT_NODE_ID_ALIGN : options.alignTo;
    normalizePositiveInt(alignTo, 'alignTo', 1, MAX_NODE_ID);

    const minBaseId = options.minBaseId !== undefined ? options.minBaseId : 1;
    normalizePositiveInt(minBaseId, 'minBaseId', 1, MAX_NODE_ID);
    const firstBaseId = alignUp(minBaseId, alignTo);

    const maxNodeId = options.maxNodeId !== undefined
      ? options.maxNodeId
      : (options.maxNodeBaseId !== undefined ? options.maxNodeBaseId : MAX_NODE_ID);
    normalizePositiveInt(maxNodeId, 'maxNodeId', 1, MAX_NODE_ID);
    if (minBaseId > maxNodeId) {
      throw new RangeError(`createNodeIdAllocator: minBaseId ${minBaseId} exceeds maxNodeId ${maxNodeId}`);
    }

    this._alignTo = alignTo;
    this._minBaseId = minBaseId;
    this._firstBaseId = firstBaseId;
    this._maxNodeId = maxNodeId;
    this._endExclusive = maxNodeId + 1;
    this._defaultBlockSize = options.defaultBlockSize === undefined ? 0 : options.defaultBlockSize;
    if (!Number.isInteger(this._defaultBlockSize) || this._defaultBlockSize < 0) {
      throw new RangeError(`createNodeIdAllocator: defaultBlockSize must be a non-negative integer, got ${options.defaultBlockSize}`);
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
    } else if (
      options === undefined
      || (options !== null && typeof options === 'object' && !Array.isArray(options))
    ) {
      if (options !== undefined && options.alignTo !== undefined) alignTo = options.alignTo;
      exactSpan = options !== undefined && options.exactSpan === true;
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
    if (
      typeof ownerIdOrHandle === 'object'
      && ownerIdOrHandle !== null
      && arguments.length > 1
    ) {
      throw new TypeError('freeBlock: pass either the handle object or positional owner/baseId arguments, not both');
    }
    if (typeof ownerIdOrHandle === 'object' && ownerIdOrHandle !== null) {
      ownerId = ownerIdOrHandle.ownerId;
      baseId = ownerIdOrHandle.baseId;
      if (isHandleLike(ownerIdOrHandle)) {
        handleIdentity = ownerIdOrHandle;
      } else if (
        Object.prototype.hasOwnProperty.call(ownerIdOrHandle, 'nodeCount')
        || Object.prototype.hasOwnProperty.call(ownerIdOrHandle, 'span')
        || Object.prototype.hasOwnProperty.call(ownerIdOrHandle, 'alignTo')
      ) {
        handleIdentity = ownerIdOrHandle;
      }
    } else {
      ownerId = ownerIdOrHandle;
      baseId = baseIdArg;
    }
    assertOwnerId(ownerId, 'freeBlock');
    if (!Number.isInteger(baseId) || baseId < 1 || baseId > this._maxNodeId) {
      throw new RangeError(`freeBlock: baseId must be an integer in [1, ${this._maxNodeId}], got ${baseId}`);
    }

    const record = this._blocks.get(baseId);
    if (!record || record.ownerId !== ownerId) {
      throw new StaleBlockError(`freeBlock: block [baseId=${baseId}] is not owned by owner ${String(ownerId)} or was already freed`, { baseId });
    }
    if (handleIdentity !== null) {
      let identityOk = true;
      if (isHandleLike(handleIdentity)) {
        identityOk = handleIdentity._owner === this
          && handleIdentity.ownerId === record.ownerId
          && handleIdentity.baseId === record.baseId
          && handleIdentity.nodeCount === record.nodeCount
          && handleIdentity.span === record.span
          && handleIdentity.alignTo === record.alignTo
          && handleIdentity._record === record;
      } else {
        identityOk = handleIdentity[SNAPSHOT_OWNER] === this
          && handleIdentity.ownerId === record.ownerId
          && handleIdentity.baseId === record.baseId
          && handleIdentity.nodeCount === record.nodeCount
          && handleIdentity.span === record.span
          && handleIdentity.alignTo === record.alignTo
          && handleIdentity[SNAPSHOT_TOKEN] === record._snapshotToken;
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
    if (typeof nodeId === 'object' && nodeId !== null) nodeId = nodeId.nodeId;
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
  writeVarint5At(asUint8Array(buf5), slotByteOffset, nodeId);
  return buf5;
}

export { patchNodeIds, VARINT_SLOT_BYTES, ROOT_SENTINEL };
