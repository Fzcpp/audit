import { asUint8Array } from '../ir/bytes.mjs';
import {
  FLAG_DISABLE_TEMPLATE,
  FLAG_TYPED_STYLE,
  LK2_OPCODES,
  compileDeltaFrame,
  compileFullFrame,
  encodeFullFrameFromState,
  normalizeFullPayload,
  normalizeNodeRecord,
  styleContentKey,
  textBundleContentKey,
  validateLk2Header,
} from './frame.mjs';
import {
  LKO2_STATUS_OK,
  LKO2_STATUS_PROTOCOL_ERROR,
  LKO2_STATUS_RESYNC,
  createResultSoA,
  peekLko2Header,
  readResultToSoA,
} from './result.mjs';

export const DEFAULT_L2_POOL_SIZE = 8;
export const DEFAULT_L2_POOL_PREFIX = 'ir:l2:';
export const MAX_TREE_KEY_POOL_SIZE = 1024;

export class Lk2SessionError extends Error {
  constructor(message, info = {}) {
    const safeInfo = info !== null && typeof info === 'object' ? info : {};
    super(typeof message === 'string' ? message : safeStringValue(message), safeInfo.cause !== undefined ? { cause: safeInfo.cause } : undefined);
    this.name = 'Lk2SessionError';
    this.code = typeof safeInfo.code === 'string' && safeInfo.code.length > 0 ? safeInfo.code : 'LK2_SESSION_ERROR';
    if (safeInfo.treeKey !== undefined) this.treeKey = safeInfo.treeKey;
    if (safeInfo.status !== undefined) this.status = safeInfo.status;
    if (safeInfo.attempts !== undefined) this.attempts = safeInfo.attempts;
    if (safeInfo.cause !== undefined) this.cause = safeInfo.cause;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)
    && Object.prototype.toString.call(value) === '[object Object]';
}

function safeStringValue(value) {
  if (value == null) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

function describeValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return '<symbol>';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'function') return '<function>';
  try {
    return String(value);
  } catch {
    return '<unprintable>';
  }
}

function safeArrayIncludes(arrayLike, key) {
  try {
    return arrayLike.includes(key);
  } catch {
    return false;
  }
}

function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${describeValue(value)}`);
  }
  return value >>> 0;
}

function assertNodeId(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 0xfffffffe) {
    throw new RangeError(`${label}: expected NodeId in [1, 0xFFFFFFFE], got ${describeValue(value)}`);
  }
  return value >>> 0;
}

export function assertTreeKeyPoolDisjoint(poolKeys, forbiddenKeys) {
  let pool;
  let other;
  try {
    pool = poolKeys instanceof Set ? new Set(poolKeys) : new Set(poolKeys);
    other = new Set(forbiddenKeys || []);
  } catch (cause) {
    throw new Lk2SessionError(`tree_key pool keys are not iterable: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
      code: 'TREE_KEY_POOL_INVALID',
      cause,
    });
  }
  const overlap = [];
  try {
    for (const key of pool) if (other.has(key)) overlap.push(key);
  } catch (cause) {
    throw new Lk2SessionError(`tree_key pool keys are not iterable: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
      code: 'TREE_KEY_POOL_INVALID',
      cause,
    });
  }
  if (overlap.length > 0) {
    throw new Lk2SessionError(`tree_key pool overlaps foreign tree keys: ${overlap.map((key) => describeValue(key)).join(', ')}`, { code: 'TREE_KEY_OVERLAP' });
  }
  return true;
}

function normalizePoolOptions(options) {
  let keys;
  if (options.treeKeys !== undefined) {
    if (!Array.isArray(options.treeKeys) || options.treeKeys.length === 0) {
      throw new TypeError('createLk2Session: treeKeys must be a non-empty array of strings');
    }
    if (options.treeKeys.length > MAX_TREE_KEY_POOL_SIZE) {
      throw new RangeError(`createLk2Session: treeKeys length ${options.treeKeys.length} exceeds ${MAX_TREE_KEY_POOL_SIZE}`);
    }
    const rawKeys = options.treeKeys;
    keys = rawKeys.map((key) => {
      if (typeof key !== 'string' || key.length === 0) throw new TypeError('createLk2Session: treeKeys entries must be non-empty strings');
      return key;
    });
  } else {
    const poolSize = options.poolSize === undefined ? DEFAULT_L2_POOL_SIZE : options.poolSize;
    if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > MAX_TREE_KEY_POOL_SIZE) {
      throw new RangeError(`createLk2Session: poolSize must be an integer in [1, ${MAX_TREE_KEY_POOL_SIZE}], got ${describeValue(poolSize)}`);
    }
    const prefix = options.poolPrefix === undefined ? DEFAULT_L2_POOL_PREFIX : options.poolPrefix;
    if (typeof prefix !== 'string' || prefix.length === 0) throw new TypeError('createLk2Session: poolPrefix must be a non-empty string');
    keys = Array.from({ length: poolSize }, (_, index) => `${prefix}${index}`);
  }
  const unique = new Set(keys);
  if (unique.size !== keys.length) throw new Error('createLk2Session: treeKeys must be unique');
  if (options.forbiddenTreeKeys !== undefined) assertTreeKeyPoolDisjoint(keys, options.forbiddenTreeKeys);
  return keys;
}

export function validateWasmExports(input) {
  let api = input;
  if (typeof WebAssembly !== 'undefined' && input instanceof WebAssembly.Instance) api = input.exports;
  if (!api || typeof api !== 'object') {
    throw new Lk2SessionError('wasm exports object is required (alloc/kernel_step/result_ptr/memory)', { code: 'WASM_ABI' });
  }
  for (const name of ['alloc', 'kernel_step', 'result_ptr']) {
    if (typeof api[name] !== 'function') {
      throw new Lk2SessionError(`wasm exports.${name} must be a function`, { code: 'WASM_ABI' });
    }
  }
  if (!api.memory || !(api.memory.buffer instanceof ArrayBuffer)
    && !(typeof SharedArrayBuffer !== 'undefined' && api.memory.buffer instanceof SharedArrayBuffer)) {
    throw new Lk2SessionError('wasm exports.memory must expose an ArrayBuffer buffer', { code: 'WASM_ABI' });
  }
  return api;
}

export async function compileLk2Wasm(source) {
  if (typeof WebAssembly === 'undefined') {
    throw new Lk2SessionError('WebAssembly API is unavailable in this host', { code: 'WASM_UNAVAILABLE' });
  }
  if (source instanceof WebAssembly.Module) return source;
  if (source instanceof WebAssembly.Instance) return null;
  const isBytes = source instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(source);
  if (!isBytes) {
    throw new TypeError('compileLk2Wasm: expected wasm bytes, WebAssembly.Module, or WebAssembly.Instance');
  }
  return WebAssembly.compile(source);
}

export async function instantiateLk2Wasm(source, imports = {}) {
  if (typeof WebAssembly === 'undefined') {
    throw new Lk2SessionError('WebAssembly API is unavailable in this host', { code: 'WASM_UNAVAILABLE' });
  }
  if (source instanceof WebAssembly.Instance) return source.exports;
  let module;
  if (source instanceof WebAssembly.Module) {
    module = source;
  } else {
    module = await compileLk2Wasm(source);
  }
  const required = typeof WebAssembly.Module.imports === 'function' ? WebAssembly.Module.imports(module) : [];
  if (required.length > 0) {
    const provided = imports && typeof imports === 'object' ? imports : {};
    const missing = required.filter((imp) => {
      const mod = provided[imp.module];
      return !mod || typeof mod !== 'object' || !(imp.name in mod);
    });
    if (missing.length > 0) {
      const names = missing.map((imp) => `${imp.module}.${imp.name} (${imp.kind})`).join(', ');
      throw new Lk2SessionError(`wasm module requires imports that were not provided: ${names}`, { code: 'WASM_IMPORTS' });
    }
  }
  try {
    return new WebAssembly.Instance(module, imports || {}).exports;
  } catch (cause) {
    throw new Lk2SessionError(`wasm instantiation failed: ${cause && cause.message ? cause.message : String(cause)}`, {
      code: 'WASM_INSTANTIATE',
      cause,
    });
  }
}

export function createEmptyTreeState(highWater = 0) {
  return {
    roots: [],
    styles: new Map(),
    texts: new Map(),
    nodes: new Map(),
    highWater: assertU32(highWater, 'createEmptyTreeState.highWater'),
  };
}

function cloneTreeState(state) {
  if (!state || !Array.isArray(state.roots) || !(state.styles instanceof Map) || !(state.texts instanceof Map) || !(state.nodes instanceof Map)) {
    throw new Lk2SessionError('invalid tree state bookkeeping', { code: 'STATE_INVALID' });
  }
  return {
    roots: state.roots.slice(),
    styles: new Map(state.styles),
    texts: new Map(state.texts),
    nodes: new Map(state.nodes),
    highWater: assertU32(state.highWater, 'treeState.highWater'),
  };
}

function compareRootNodes(state, a, b) {
  const na = state.nodes.get(a);
  const nb = state.nodes.get(b);
  const orderDelta = (na ? na.order : 0) - (nb ? nb.order : 0);
  return orderDelta !== 0 ? orderDelta : a - b;
}

function sortRootsInPlace(state) {
  state.roots.sort((a, b) => compareRootNodes(state, a, b));
}

function buildChildrenMap(state) {
  const map = new Map();
  for (const node of state.nodes.values()) {
    if (node.parentId === null) continue;
    let list = map.get(node.parentId);
    if (!list) { list = []; map.set(node.parentId, list); }
    list.push(node.id);
  }
  return map;
}

function opName(code) {
  for (const [name, value] of Object.entries(LK2_OPCODES)) if (value === code) return name;
  if (typeof code === 'number' && Number.isFinite(code)) return `0x${code.toString(16)}`;
  if (typeof code === 'bigint') return `0x${code.toString(16)}`;
  return '<unknown>';
}

function stateError(code, message) {
  throw new Lk2SessionError(message, { code });
}

export function applyDeltaOps(baseState, ops) {
  if (!Array.isArray(ops)) throw new TypeError('applyDeltaOps: ops must be an array');
  const state = cloneTreeState(baseState);
  const fail = (code, message) => stateError(code, `applyDeltaOps: ${message}`);
  if (ops.length === 1 && isPlainObject(ops[0]) && ops[0].op === LK2_OPCODES.RESET) {
    return createEmptyTreeState(0);
  }
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    if (!isPlainObject(op)) {
      fail('STATE_INVALID', `Invalid op at op[${index}]: expected an op object`);
    }
    const tag = `${opName(op.op)} at op[${index}]`;
    if (op.op === LK2_OPCODES.RESET) {
      fail('STATE_INVALID', `${tag}: Reset must be the only op in a delta frame`);
    } else if (op.op === LK2_OPCODES.SET_VIEWPORT) {
      continue;
    } else if (op.op === LK2_OPCODES.UPSERT_STYLE) {
      if (state.styles.has(op.styleId)) {
        if (styleContentKey(state.styles.get(op.styleId)) !== styleContentKey(op.style)) {
          fail('UPSERT_IMMUTABLE', `${tag}: UpsertStyle ${op.styleId} has different content than committed style`);
        }
      } else {
        state.styles.set(op.styleId, op.style);
      }
    } else if (op.op === LK2_OPCODES.UPSERT_TEXT) {
      if (state.texts.has(op.textId)) {
        if (textBundleContentKey(state.texts.get(op.textId)) !== textBundleContentKey(op.bundle)) {
          fail('UPSERT_IMMUTABLE', `${tag}: UpsertText ${op.textId} has different content than committed text bundle`);
        }
      } else {
        state.texts.set(op.textId, op.bundle);
      }
    } else if (op.op === LK2_OPCODES.REMOVE_SUBTREE) {
      if (!state.nodes.has(op.nodeId)) fail('STATE_INVALID', `${tag}: RemoveSubtree node ${op.nodeId} does not exist`);
      const children = buildChildrenMap(state);
      const removed = new Set();
      const stack = [op.nodeId];
      while (stack.length > 0) {
        const id = stack.pop();
        if (removed.has(id)) continue;
        removed.add(id);
        const kids = children.get(id);
        if (kids) for (const kid of kids) stack.push(kid);
      }
      for (const id of removed) state.nodes.delete(id);
      state.roots = state.roots.filter((id) => !removed.has(id));
    } else if (op.op === LK2_OPCODES.MOVE_NODE) {
      const node = state.nodes.get(op.nodeId);
      if (!node) fail('STATE_INVALID', `${tag}: MoveNode node ${op.nodeId} does not exist`);
      if (op.parentId !== null) {
        if (!state.nodes.has(op.parentId)) fail('STATE_INVALID', `${tag}: MoveNode new parent ${op.parentId} does not exist`);
        let cursor = op.parentId;
        let guard = 0;
        while (cursor !== null) {
          if (cursor === op.nodeId) fail('STATE_INVALID', `${tag}: MoveNode would create a cycle (node ${op.nodeId} is an ancestor of new parent ${op.parentId})`);
          const current = state.nodes.get(cursor);
          if (!current) fail('STATE_INVALID', `${tag}: MoveNode ancestor ${cursor} missing from state`);
          cursor = current.parentId;
          guard += 1;
          if (guard > state.nodes.size + 1) fail('STATE_INVALID', `${tag}: MoveNode ancestor walk exceeded node count`);
        }
      }
      const oldParent = node.parentId;
      state.nodes.set(op.nodeId, { ...node, parentId: op.parentId, order: op.order });
      if (oldParent === null) state.roots = state.roots.filter((id) => id !== op.nodeId);
      if (op.parentId === null) {
        state.roots.push(op.nodeId);
        sortRootsInPlace(state);
      }
    } else if (op.op === LK2_OPCODES.SET_STYLE) {
      const node = state.nodes.get(op.nodeId);
      if (!node) fail('STATE_INVALID', `${tag}: SetStyle node ${op.nodeId} does not exist`);
      if (!state.styles.has(op.styleId)) fail('STATE_INVALID', `${tag}: SetStyle references missing style_id ${op.styleId}`);
      state.nodes.set(op.nodeId, { ...node, styleId: op.styleId });
    } else if (op.op === LK2_OPCODES.SET_TEXT) {
      const node = state.nodes.get(op.nodeId);
      if (!node) fail('STATE_INVALID', `${tag}: SetText node ${op.nodeId} does not exist`);
      if (!state.texts.has(op.textRef)) fail('STATE_INVALID', `${tag}: SetText references missing text_ref ${op.textRef}`);
      state.nodes.set(op.nodeId, { ...node, textRef: op.textRef });
    } else if (op.op === LK2_OPCODES.SET_CHILDREN_ORDER) {
      if (!Array.isArray(op.childIds)) {
        fail('STATE_INVALID', `${tag}: SetChildrenOrder childIds must be an array`);
      }
      let expected;
      if (op.parentId === null) {
        expected = state.roots.slice();
      } else {
        if (!state.nodes.has(op.parentId)) fail('STATE_INVALID', `${tag}: SetChildrenOrder parent ${op.parentId} does not exist`);
        expected = [];
        for (const node of state.nodes.values()) if (node.parentId === op.parentId) expected.push(node.id);
      }
      if (expected.length !== op.childIds.length) {
        fail('STATE_INVALID', `${tag}: SetChildrenOrder expects ${expected.length} children but got ${op.childIds.length}`);
      }
      const expectedSet = new Set(expected);
      for (const id of op.childIds) {
        if (!expectedSet.has(id)) fail('STATE_INVALID', `${tag}: SetChildrenOrder child ${id} is not a current child of ${op.parentId === null ? 'roots' : op.parentId}`);
      }
      for (let position = 0; position < op.childIds.length; position += 1) {
        const id = op.childIds[position];
        const node = state.nodes.get(id);
        state.nodes.set(id, { ...node, order: position });
      }
      if (op.parentId === null) state.roots = op.childIds.slice();
      else sortRootsInPlace(state);
    } else if (op.op === LK2_OPCODES.INSERT_NODE) {
      const record = normalizeNodeRecord(op.record, `${tag}.record`);
      if (record.id <= state.highWater) {
        fail('NODE_ID_HIGH_WATER', `${tag}: InsertNode ${record.id} must be > highWater ${state.highWater}`);
      }
      if (state.nodes.has(record.id)) fail('STATE_INVALID', `${tag}: InsertNode ${record.id} already exists`);
      if (!state.styles.has(record.styleId)) fail('STATE_INVALID', `${tag}: InsertNode references missing style_id ${record.styleId}`);
      if (!state.texts.has(record.textRef)) fail('STATE_INVALID', `${tag}: InsertNode references missing text_ref ${record.textRef}`);
      if (record.firstLine && !state.styles.has(record.firstLine.styleId)) {
        fail('STATE_INVALID', `${tag}: InsertNode firstLine references missing style_id ${record.firstLine.styleId}`);
      }
      if (record.parentId !== null) {
        const parent = state.nodes.get(record.parentId);
        if (!parent) fail('STATE_INVALID', `${tag}: InsertNode parent ${record.parentId} does not exist`);
      }
      state.nodes.set(record.id, record);
      state.highWater = record.id;
      if (record.parentId === null) {
        state.roots.push(record.id);
        sortRootsInPlace(state);
      }
    } else if (op.op === LK2_OPCODES.INVALIDATE) {
      if (op.nodeId !== null && !state.nodes.has(op.nodeId)) {
        fail('STATE_INVALID', `${tag}: Invalidate node ${op.nodeId} does not exist`);
      }
    } else {
      fail('STATE_INVALID', `${tag}: unsupported delta op`);
    }
  }
  return state;
}

function defaultIdentityIdToSlot(capacity) {
  const mapping = new Uint32Array(capacity + 1);
  for (let id = 1; id <= capacity; id += 1) mapping[id] = id;
  return mapping;
}

export class Lk2Session {
  constructor(apiInput, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    this.exports = validateWasmExports(apiInput);
    const keys = normalizePoolOptions(opts);
    this.poolKeys = Object.freeze(keys.slice());
    this._slots = new Map();
    for (const key of keys) {
      this._slots.set(key, {
        key,
        inUse: false,
        freshOwner: true,
        tree: null,
        highWater: 0,
        wasmState: 'none',
        lastViewport: null,
        sentAny: false,
      });
    }
    this._activeTreeKey = null;
    this._frameSeq = 0;
    const capacity = opts.capacity === undefined ? 256 : opts.capacity;
    if (opts.soa !== undefined) {
      this._soa = opts.soa;
      this._idToSlotOverride = opts.idToSlot !== undefined ? opts.idToSlot : undefined;
    } else {
      const idToSlot = opts.idToSlot === undefined ? defaultIdentityIdToSlot(capacity) : opts.idToSlot;
      this._soa = createResultSoA({
        capacity,
        lineCapacity: opts.lineCapacity,
        idToSlot,
      });
      this._idToSlotOverride = undefined;
    }
    this._controlSoa = createResultSoA({ capacity: 4, lineCapacity: 4 });

    if (opts.treeKey !== undefined) {
      if (typeof opts.treeKey !== 'string' || !safeArrayIncludes(this.poolKeys, opts.treeKey)) {
        throw new Lk2SessionError(`createLk2Session: treeKey '${describeValue(opts.treeKey)}' is not in the bounded pool (${keys.join(', ')})`, {
          code: 'TREE_KEY_NOT_IN_POOL',
          treeKey: opts.treeKey,
        });
      }
      if (!this._slots.has(opts.treeKey)) {
        throw new Lk2SessionError(`createLk2Session: treeKey '${describeValue(opts.treeKey)}' is not in the bounded pool (${keys.join(', ')})`, {
          code: 'TREE_KEY_NOT_IN_POOL',
          treeKey: opts.treeKey,
        });
      }
      this.acquireTreeKey(opts.treeKey);
    } else {
      this.acquireTreeKey(keys[0]);
    }
  }

  get soa() { return this._soa; }
  get activeTreeKey() { return this._activeTreeKey; }
  get treeKey() { return this._activeTreeKey; }

  ownedTreeKeys() {
    return Array.from(this._slots.values()).filter((slot) => slot.inUse).map((slot) => slot.key);
  }

  acquireTreeKey(preferredKey) {
    let slot = null;
    if (preferredKey !== undefined) {
      if (typeof preferredKey !== 'string') throw new TypeError('acquireTreeKey: preferredKey must be a string');
      const candidate = this._slots.get(preferredKey);
      if (!candidate) {
        throw new Lk2SessionError(`acquireTreeKey: treeKey '${preferredKey}' is not in the bounded pool (${this.poolKeys.join(', ')})`, {
          code: 'TREE_KEY_NOT_IN_POOL',
          treeKey: preferredKey,
        });
      }
      if (candidate.inUse) {
        throw new Lk2SessionError(`acquireTreeKey: treeKey '${preferredKey}' is already owned by this session`, {
          code: 'TREE_KEY_IN_USE',
          treeKey: preferredKey,
        });
      }
      slot = candidate;
    } else {
      for (const candidate of this._slots.values()) {
        if (!candidate.inUse) { slot = candidate; break; }
      }
      if (!slot) {
        throw new Lk2SessionError(`acquireTreeKey: bounded tree_key pool exhausted (size=${this.poolKeys.length})`, {
          code: 'POOL_EXHAUSTED',
        });
      }
    }
    slot.inUse = true;
    slot.freshOwner = true;
    slot.tree = null;
    this._activeTreeKey = slot.key;
    return slot.key;
  }

  selectTreeKey(key) {
    if (typeof key !== 'string' || !safeArrayIncludes(this.poolKeys, key)) {
      throw new Lk2SessionError(`selectTreeKey: treeKey '${describeValue(key)}' is not in pool`, { code: 'TREE_KEY_NOT_IN_POOL', treeKey: key });
    }
    const slot = this._slots.get(key);
    if (!slot) throw new Lk2SessionError(`selectTreeKey: treeKey '${describeValue(key)}' is not in pool`, { code: 'TREE_KEY_NOT_IN_POOL', treeKey: key });
    if (!slot.inUse) throw new Lk2SessionError(`selectTreeKey: treeKey '${describeValue(key)}' is not owned`, { code: 'TREE_KEY_NOT_OWNED', treeKey: key });
    this._activeTreeKey = key;
    return key;
  }

  releaseTreeKey(key, options = {}) {
    if (typeof key !== 'string' || !safeArrayIncludes(this.poolKeys, key)) {
      throw new Lk2SessionError(`releaseTreeKey: treeKey '${describeValue(key)}' is not in pool`, { code: 'TREE_KEY_NOT_IN_POOL', treeKey: key });
    }
    const slot = this._slots.get(key);
    if (!slot) throw new Lk2SessionError(`releaseTreeKey: treeKey '${describeValue(key)}' is not in pool`, { code: 'TREE_KEY_NOT_IN_POOL', treeKey: key });
    if (!slot.inUse) throw new Lk2SessionError(`releaseTreeKey: treeKey '${describeValue(key)}' is not owned`, { code: 'TREE_KEY_NOT_OWNED', treeKey: key });
    const resetRequested = options !== null && typeof options === 'object' && options.reset === true;
    if (resetRequested && slot.wasmState === 'live') {
      const resetSummary = this._sendResetFrame(slot, FLAG_TYPED_STYLE, slot.lastViewport || { width: 1, height: 1, dpr: 1 }, []);
      if (resetSummary.status === LKO2_STATUS_PROTOCOL_ERROR) {
        throw new Lk2SessionError(`releaseTreeKey: Reset on treeKey '${describeValue(key)}' failed with status=2`, {
          code: 'PROTOCOL_ERROR',
          status: 2,
          treeKey: key,
        });
      }
      slot.wasmState = 'reset';
      slot.highWater = 0;
    }
    slot.inUse = false;
    slot.freshOwner = true;
    slot.tree = null;
    if (this._activeTreeKey === key) {
      const next = Array.from(this._slots.values()).find((candidate) => candidate.inUse);
      this._activeTreeKey = next ? next.key : null;
    }
    return key;
  }

  _allocateFrameId() {
    this._frameSeq = (this._frameSeq + 1) >>> 0;
    if (this._frameSeq === 0) this._frameSeq = 1;
    return this._frameSeq;
  }

  _noteExternalFrameId(frameId) {
    if (Number.isInteger(frameId) && frameId > this._frameSeq) this._frameSeq = frameId;
  }

  _resolvePayload(arg1, arg2, methodName) {
    let payload;
    if (typeof arg1 === 'string') {
      if (arg2 !== undefined && !isPlainObject(arg2)) throw new TypeError(`${methodName}: payload must be an object`);
      const extra = arg2 || {};
      if (extra.treeKey !== undefined && extra.treeKey !== arg1) {
        throw new TypeError(`${methodName}: conflicting treeKey argument '${arg1}' and payload.treeKey '${describeValue(extra.treeKey)}'`);
      }
      payload = { ...extra, treeKey: arg1 };
    } else {
      payload = arg1;
    }
    if (!isPlainObject(payload)) throw new TypeError(`${methodName}: expected payload object`);
    const treeKey = payload.treeKey !== undefined ? payload.treeKey : this._activeTreeKey;
    if (treeKey === null || treeKey === undefined) {
      throw new Lk2SessionError(`${methodName}: no active treeKey; acquire/select one first`, { code: 'NO_ACTIVE_TREE_KEY' });
    }
    if (typeof treeKey !== 'string' || !safeArrayIncludes(this.poolKeys, treeKey)) {
      throw new Lk2SessionError(`${methodName}: treeKey '${describeValue(treeKey)}' is not in the bounded pool (${this.poolKeys.join(', ')})`, {
        code: 'TREE_KEY_NOT_IN_POOL',
        treeKey,
      });
    }
    const slot = this._slots.get(treeKey);
    if (!slot) {
      throw new Lk2SessionError(`${methodName}: treeKey '${describeValue(treeKey)}' is not in the bounded pool (${this.poolKeys.join(', ')})`, {
        code: 'TREE_KEY_NOT_IN_POOL',
        treeKey,
      });
    }
    if (!slot.inUse) {
      throw new Lk2SessionError(`${methodName}: treeKey '${describeValue(treeKey)}' is not owned; call acquireTreeKey()`, {
        code: 'TREE_KEY_NOT_OWNED',
        treeKey,
      });
    }
    return { payload, treeKey, slot };
  }

  _transport(frameBytes, targetSoa, expectedFrameId, treeKey) {
    const api = this.exports;
    const len = frameBytes.byteLength;
    let pointer;
    try {
      pointer = api.alloc(len);
    } catch (cause) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: wasm alloc(${len}) threw: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
        code: 'WASM_ABI',
        treeKey,
        cause,
      });
    }
    let inputView;
    try {
      inputView = new Uint8Array(api.memory.buffer, pointer, len);
    } catch (cause) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: wasm alloc(${len}) returned unusable pointer ${describeValue(pointer)}`, {
        code: 'WASM_ABI',
        treeKey,
        cause,
      });
    }
    inputView.set(frameBytes);
    let outputLength;
    try {
      outputLength = api.kernel_step(pointer, len);
    } catch (cause) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: kernel_step threw: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
        code: 'WASM_ABI',
        treeKey,
        cause,
      });
    }
    if (!Number.isInteger(outputLength) || outputLength < 0) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: kernel_step returned invalid length ${describeValue(outputLength)}`, {
        code: 'WASM_ABI',
        treeKey,
      });
    }
    let resultPointer;
    try {
      resultPointer = api.result_ptr();
    } catch (cause) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: result_ptr() threw: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
        code: 'WASM_ABI',
        treeKey,
        cause,
      });
    }
    if (!Number.isInteger(resultPointer) || resultPointer < 0) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: result_ptr() returned invalid pointer ${describeValue(resultPointer)}`, {
        code: 'WASM_ABI',
        treeKey,
      });
    }
    try {
      const header = peekLko2Header(resultPointer, outputLength, { memory: api.memory });
      const resultOptions = {
        memory: api.memory,
        expectedFrameId,
        allowNonZeroStatus: true,
      };
      let resultTarget = targetSoa;
      if (header.status !== LKO2_STATUS_OK) {
        // Non-OK frames (resync / protocol_error) must never touch the committed target SoA.
        resultTarget = this._controlSoa;
      } else if (this._idToSlotOverride !== undefined && this._idToSlotOverride !== null) {
        resultOptions.idToSlot = this._idToSlotOverride;
      }
      return readResultToSoA(resultPointer, outputLength, resultTarget, resultOptions);
    } catch (cause) {
      throw new Lk2SessionError(`treeKey ${describeValue(treeKey)}: failed to decode LKO2 result: ${describeValue(cause && cause.message !== undefined ? cause.message : cause)}`, {
        code: 'RESULT_DECODE_ERROR',
        treeKey,
        cause,
      });
    }
  }

  _sendResetFrame(slot, flags, viewport, attempts) {
    const frameId = this._allocateFrameId();
    const compiled = compileDeltaFrame({
      frameId,
      flags,
      viewport,
      treeKey: slot.key,
      ops: [{ op: 'Reset' }],
    });
    const summary = this._transport(compiled.bytes, this._controlSoa, frameId, slot.key);
    attempts.push({ kind: 'reset', frameId, status: summary.status });
    if (summary.status === LKO2_STATUS_PROTOCOL_ERROR) slot.wasmState = 'awaiting_full';
    return summary;
  }

  rawStep(frameBytes, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const bytes = asUint8Array(frameBytes);
    const header = validateLk2Header(bytes);
    const soa = opts.soa !== undefined ? opts.soa : this._soa;
    let expectedFrameId = header.frameId;
    if (opts.expectedFrameId !== undefined) {
      expectedFrameId = assertU32(opts.expectedFrameId, 'rawStep.expectedFrameId');
    }
    const summary = this._transport(bytes, soa, expectedFrameId, header.treeKey);
    if (opts.requireOk === true && summary.status !== LKO2_STATUS_OK) {
      throw new Lk2SessionError(`rawStep: kernel_step returned status=${summary.status} for frame_id=${header.frameId}`, {
        code: summary.status === LKO2_STATUS_RESYNC ? 'RESYNC' : 'PROTOCOL_ERROR',
        status: summary.status,
        treeKey: header.treeKey,
      });
    }
    return { header, result: summary };
  }

  sendFull(arg1, arg2) {
    const { payload, treeKey, slot } = this._resolvePayload(arg1, arg2, 'sendFull');
    const hasFrameId = payload.frameId !== undefined;
    const requestedFrameId = hasFrameId ? assertU32(payload.frameId, 'sendFull.frameId') : undefined;
    const normalized = normalizeFullPayload({ ...payload, treeKey, frameId: requestedFrameId === undefined ? 0 : requestedFrameId });
    const state = normalized.state;
    const attempts = [];
    const targetSoa = payload.soa !== undefined ? payload.soa : this._soa;

    if (slot.freshOwner && slot.wasmState === 'live') {
      const resetSummary = this._sendResetFrame(slot, normalized.flags, normalized.viewport, attempts);
      if (resetSummary.status === LKO2_STATUS_PROTOCOL_ERROR) {
        throw new Lk2SessionError(`sendFull: pre-Full Reset on reused treeKey ${treeKey} failed with status=2`, {
          code: 'PROTOCOL_ERROR',
          status: 2,
          treeKey,
          attempts,
        });
      }
      slot.wasmState = 'reset';
      slot.tree = null;
      slot.highWater = 0;
    }

    if (slot.tree !== null) {
      for (const id of state.nodes.keys()) {
        if (!slot.tree.nodes.has(id) && id <= slot.highWater) {
          throw new Lk2SessionError(
            `sendFull: new NodeId ${id} on treeKey ${treeKey} must be > highWater ${slot.highWater} (not present in previous live tree)`,
            { code: 'NODE_ID_HIGH_WATER', treeKey, attempts },
          );
        }
      }
    } else if (slot.wasmState === 'awaiting_full' || slot.wasmState === 'live') {
      for (const id of state.nodes.keys()) {
        if (id <= slot.highWater) {
          throw new Lk2SessionError(
            `sendFull: NodeId ${id} on reused treeKey ${treeKey} must be > highWater ${slot.highWater}`,
            { code: 'NODE_ID_HIGH_WATER', treeKey, attempts },
          );
        }
      }
    }

    const frameId = hasFrameId ? requestedFrameId : this._allocateFrameId();
    if (hasFrameId) this._noteExternalFrameId(frameId);
    const bytes = encodeFullFrameFromState(state, {
      frameId,
      flags: normalized.flags,
      viewport: normalized.viewport,
      treeKey,
    });

    let summary;
    try {
      summary = this._transport(bytes, targetSoa, frameId, treeKey);
    } catch (error) {
      if (error instanceof Lk2SessionError && error.code === 'RESULT_DECODE_ERROR') slot.wasmState = 'awaiting_full';
      throw error;
    }
    attempts.push({ kind: 'full', frameId, status: summary.status });
    if (summary.status !== LKO2_STATUS_OK) {
      if (summary.status === LKO2_STATUS_PROTOCOL_ERROR) {
        slot.wasmState = slot.tree !== null ? 'awaiting_full' : 'none';
      }
      throw new Lk2SessionError(
        `sendFull: kernel_step returned status=${summary.status} for treeKey ${treeKey} frame_id=${frameId}`,
        { code: 'PROTOCOL_ERROR', status: summary.status, treeKey, attempts },
      );
    }
    const nextHighWater = Math.max(slot.highWater >>> 0, state.highWater >>> 0);
    const committedState = { ...state, highWater: nextHighWater };
    slot.tree = committedState;
    slot.highWater = nextHighWater;
    slot.wasmState = 'live';
    slot.freshOwner = false;
    slot.sentAny = true;
    slot.lastViewport = { ...normalized.viewport };
    return { ...summary, treeKey, kind: 'full', healed: false, attempts };
  }

  sendDelta(arg1, arg2) {
    const { payload, treeKey, slot } = this._resolvePayload(arg1, arg2, 'sendDelta');
    if (slot.wasmState === 'awaiting_full') {
      throw new Lk2SessionError(
        `sendDelta: treeKey ${treeKey} is awaiting Full after a protocol error; call sendFull() to self-heal`,
        { code: 'AWAITING_FULL', treeKey },
      );
    }
    if (slot.wasmState === 'reset') {
      throw new Lk2SessionError(
        `sendDelta: treeKey ${treeKey} was Reset and awaits a Full frame; call sendFull()`,
        { code: 'AWAITING_FULL', treeKey },
      );
    }
    let baseState = slot.tree;
    if (baseState === null) {
      if (slot.wasmState === 'none' && slot.freshOwner) baseState = createEmptyTreeState(0);
      else {
        throw new Lk2SessionError(
          `sendDelta: treeKey ${treeKey} has no committed baseline; send a Full frame first`,
          { code: 'NO_BASELINE', treeKey },
        );
      }
    }
    const viewport = payload.viewport !== undefined ? payload.viewport : slot.lastViewport;
    if (viewport === undefined || viewport === null) {
      throw new Lk2SessionError(`sendDelta: treeKey ${treeKey} has no viewport (pass viewport or send Full first)`, {
        code: 'MISSING_VIEWPORT',
        treeKey,
      });
    }
    const hasFrameId = payload.frameId !== undefined;
    const frameId = hasFrameId ? assertU32(payload.frameId, 'sendDelta.frameId') : this._allocateFrameId();
    if (hasFrameId) this._noteExternalFrameId(frameId);
    const compiled = compileDeltaFrame({ ...payload, treeKey, frameId, viewport });
    const nextState = applyDeltaOps(baseState, compiled.ops);
    const isReset = compiled.ops.length === 1 && compiled.ops[0].op === LK2_OPCODES.RESET;
    let effectiveViewport = compiled.viewport;
    for (const op of compiled.ops) {
      if (op.op === LK2_OPCODES.SET_VIEWPORT) effectiveViewport = op.viewport;
    }
    const attempts = [];
    const targetSoa = payload.soa !== undefined ? payload.soa : this._soa;

    let summary;
    try {
      summary = this._transport(compiled.bytes, targetSoa, frameId, treeKey);
    } catch (error) {
      if (error instanceof Lk2SessionError && error.code === 'RESULT_DECODE_ERROR') slot.wasmState = 'awaiting_full';
      throw error;
    }
    attempts.push({ kind: 'delta', frameId, status: summary.status });

    if (summary.status === LKO2_STATUS_OK) {
      slot.tree = nextState;
      slot.highWater = isReset ? 0 : nextState.highWater >>> 0;
      slot.wasmState = isReset ? 'reset' : 'live';
      slot.freshOwner = false;
      slot.sentAny = true;
      slot.lastViewport = { ...effectiveViewport };
      return { ...summary, treeKey, kind: 'delta', healed: false, attempts };
    }

    if (summary.status === LKO2_STATUS_RESYNC) {
      const healFrameId = this._allocateFrameId();
      const healCompiled = compileFullFrame({
        frameId: healFrameId,
        flags: compiled.flags,
        viewport: effectiveViewport,
        treeKey,
        roots: nextState.roots.slice(),
        styles: Array.from(nextState.styles, ([id, style]) => ({ id, style })),
        texts: Array.from(nextState.texts, ([id, bundle]) => ({ id, bundle })),
        nodes: Array.from(nextState.nodes.values(), (node) => ({ ...node })),
      });
      let healSummary;
      try {
        healSummary = this._transport(healCompiled.bytes, targetSoa, healFrameId, treeKey);
      } catch (error) {
        if (error instanceof Lk2SessionError && error.code === 'RESULT_DECODE_ERROR') slot.wasmState = 'awaiting_full';
        throw error;
      }
      attempts.push({ kind: 'full', frameId: healFrameId, status: healSummary.status, heal: true });
      if (healSummary.status === LKO2_STATUS_OK) {
        slot.tree = nextState;
        slot.highWater = nextState.highWater >>> 0;
        slot.wasmState = 'live';
        slot.freshOwner = false;
        slot.sentAny = true;
        slot.lastViewport = { ...effectiveViewport };
        return { ...healSummary, treeKey, kind: 'delta', healed: true, attempts };
      }
      slot.tree = null;
      slot.freshOwner = true;
      slot.wasmState = healSummary.status === LKO2_STATUS_PROTOCOL_ERROR ? 'awaiting_full' : 'none';
      throw new Lk2SessionError(
        `sendDelta: status=1 resync retry Full failed with status=${healSummary.status} on treeKey ${treeKey}`,
        { code: 'RESYNC_RETRY_FAILED', status: healSummary.status, treeKey, attempts },
      );
    }

    slot.wasmState = 'awaiting_full';
    throw new Lk2SessionError(
      `sendDelta: kernel_step returned status=${summary.status} (protocol_error) on treeKey ${treeKey} frame_id=${frameId}; wasm rolled back and awaits Full self-heal`,
      { code: 'PROTOCOL_ERROR', status: summary.status, treeKey, attempts },
    );
  }

  sendReset(arg1, arg2) {
    let payload;
    if (typeof arg1 === 'string') {
      if (arg2 !== undefined && !isPlainObject(arg2)) throw new TypeError('sendReset: payload must be an object');
      payload = { ...(arg2 || {}), treeKey: arg1 };
    } else if (arg1 === undefined) {
      payload = {};
    } else if (isPlainObject(arg1)) {
      payload = { ...arg1 };
    } else {
      throw new TypeError('sendReset: expected payload object');
    }
    payload.ops = [{ op: 'Reset' }];
    return this.sendDelta(payload);
  }
}

export function createLk2Session(apiOrInstanceOrModule, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof WebAssembly !== 'undefined' && apiOrInstanceOrModule instanceof WebAssembly.Module) {
    const instance = new WebAssembly.Instance(apiOrInstanceOrModule, opts.imports || {});
    return new Lk2Session(instance.exports, opts);
  }
  if (typeof WebAssembly !== 'undefined' && apiOrInstanceOrModule instanceof WebAssembly.Instance) {
    return new Lk2Session(apiOrInstanceOrModule.exports, opts);
  }
  if (apiOrInstanceOrModule instanceof ArrayBuffer || ArrayBuffer.isView(apiOrInstanceOrModule)) {
    throw new TypeError('createLk2Session: raw wasm bytes require async createLk2SessionFromWasm(source, options)');
  }
  return new Lk2Session(apiOrInstanceOrModule, opts);
}

export async function createLk2SessionFromWasm(source, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const exportsObj = await instantiateLk2Wasm(source, opts.imports || {});
  return new Lk2Session(exportsObj, opts);
}

export { FLAG_DISABLE_TEMPLATE, FLAG_TYPED_STYLE };
