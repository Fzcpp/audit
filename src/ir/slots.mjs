export const SET_F32 = 1;
export const SET_U32 = 2;
export const SET_I32 = 3;
export const APPLY_STATE_PATCH = 4;
export const SET_VISIBLE = 5;

export const SLOT_OPCODES = Object.freeze({
  SET_F32,
  SET_U32,
  SET_I32,
  APPLY_STATE_PATCH,
  SET_VISIBLE,
});

export const OPCODES = SLOT_OPCODES;
export const OP_SET_F32 = SET_F32;
export const OP_SET_U32 = SET_U32;
export const OP_SET_I32 = SET_I32;
export const OP_APPLY_STATE_PATCH = APPLY_STATE_PATCH;
export const OP_SET_VISIBLE = SET_VISIBLE;

export const PATCH_VALUE_TYPES = Object.freeze({
  F32: 1,
  U32: 2,
  I32: 3,
  U16: 4,
  U8: 5,
  I16: 6,
});

export const VALUE_TYPES = PATCH_VALUE_TYPES;

const VALUE_TYPE_NAMES = new Map([
  [1, 'f32'], [2, 'u32'], [3, 'i32'], [4, 'u16'], [5, 'u8'], [6, 'i16'],
  ['f32', 'f32'], ['float32', 'f32'],
  ['u32', 'u32'], ['uint32', 'u32'],
  ['i32', 'i32'], ['int32', 'i32'],
  ['u16', 'u16'], ['uint16', 'u16'],
  ['i16', 'i16'], ['int16', 'i16'],
  ['u8', 'u8'], ['uint8', 'u8'], ['byte', 'u8'],
]);

function isTypedArray(value) {
  return value != null && ArrayBuffer.isView(value) && typeof value.BYTES_PER_ELEMENT === 'number' && typeof value.length === 'number';
}

function viewKindOf(view) {
  if (view instanceof Float32Array) return 'f32';
  if (view instanceof Uint32Array) return 'u32';
  if (view instanceof Int32Array) return 'i32';
  if (view instanceof Uint16Array) return 'u16';
  if (view instanceof Int16Array) return 'i16';
  if (view instanceof Uint8Array) return 'u8';
  const name = Object.prototype.toString.call(view);
  if (name === '[object Float32Array]') return 'f32';
  if (name === '[object Uint32Array]') return 'u32';
  if (name === '[object Int32Array]') return 'i32';
  if (name === '[object Uint16Array]') return 'u16';
  if (name === '[object Int16Array]') return 'i16';
  if (name === '[object Uint8Array]') return 'u8';
  return null;
}

function pickView(target, names) {
  if (!target) return null;
  for (const name of names) {
    if (isTypedArray(target[name])) return target[name];
  }
  return null;
}

function assertNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${label}: expected non-negative integer, got ${value}`);
  return value;
}

function normalizeValueType(valueType) {
  const key = typeof valueType === 'string' ? valueType.toLowerCase() : valueType;
  const normalized = VALUE_TYPE_NAMES.get(key);
  if (!normalized) throw new Error(`applySlotOps: unsupported patch valueType ${String(valueType)}`);
  return normalized;
}

function resolveOpByteOffset(op, elementBytes, viewBasePoolOffset) {
  let byteOffset;
  if (Array.isArray(op)) {
    byteOffset = op[1];
  } else if (op.byteOffset !== undefined || op.offset !== undefined) {
    byteOffset = op.byteOffset !== undefined ? op.byteOffset : op.offset;
  } else if (op.byteOffsetInPool !== undefined) {
    byteOffset = op.byteOffsetInPool - viewBasePoolOffset;
  } else {
    const index = op.index !== undefined ? op.index : op.fieldIndex !== undefined ? op.fieldIndex : op.slotIndex;
    if (index === undefined) throw new RangeError('applySlotOps: op requires byteOffset or index');
    byteOffset = index * elementBytes;
  }
  assertNonNegInt(byteOffset, 'applySlotOps byteOffset');
  if (byteOffset % elementBytes !== 0) {
    throw new RangeError(`applySlotOps: byteOffset ${byteOffset} is not ${elementBytes}-byte aligned`);
  }
  return byteOffset;
}

export function applySlotOps(target, ops, dirtyRanges) {
  if (!target || (typeof target !== 'object' && !isTypedArray(target))) {
    throw new TypeError('applySlotOps: target must be an object of typed array views');
  }
  if (!ops || typeof ops === 'string' || typeof ops[Symbol.iterator] !== 'function') {
    throw new TypeError('applySlotOps: ops must be iterable');
  }
  const dirty = dirtyRanges === undefined ? [] : dirtyRanges;
  if (!dirty || typeof dirty.push !== 'function') {
    throw new TypeError('applySlotOps: dirtyRanges must be an array when provided');
  }

  const targetKind = isTypedArray(target) ? viewKindOf(target) : null;
  if (isTypedArray(target) && !targetKind) {
    throw new TypeError(`applySlotOps: unsupported typed array target kind ${Object.prototype.toString.call(target)}`);
  }
  const targetObj = isTypedArray(target) ? { [targetKind]: target } : target;
  const f32 = pickView(targetObj, ['f32', 'float32', 'f32View', 'float32View']);
  const u32 = pickView(targetObj, ['u32', 'uint32', 'u32View', 'uint32View']);
  const i32 = pickView(targetObj, ['i32', 'int32', 'i32View', 'int32View']);
  const u16 = pickView(targetObj, ['u16', 'uint16', 'u16View', 'uint16View']);
  const i16 = pickView(targetObj, ['i16', 'int16', 'i16View', 'int16View']);
  const u8 = pickView(targetObj, ['u8', 'uint8', 'u8View', 'bytes', 'bytesView']);
  const visible = pickView(targetObj, ['visible', 'visibleView', 'visibleFlagView']);

  const viewBasePoolOffset = targetObj.poolByteOffset !== undefined ? targetObj.poolByteOffset : (targetObj.viewByteOffset !== undefined ? targetObj.viewByteOffset : 0);
  assertNonNegInt(viewBasePoolOffset, 'target.poolByteOffset');
  const visibleBasePoolOffset = targetObj.visiblePoolByteOffset !== undefined ? targetObj.visiblePoolByteOffset : viewBasePoolOffset;
  assertNonNegInt(visibleBasePoolOffset, 'target.visiblePoolByteOffset');

  let applying = false;

  const pushDirty = (poolStart, byteSize) => {
    const poolEnd = poolStart + byteSize;
    if (poolEnd <= poolStart) return;
    if (dirty.length > 0 && Array.isArray(dirty[dirty.length - 1])) dirty.push([poolStart, poolEnd]);
    else dirty.push({ start: poolStart, end: poolEnd });
  };

  const requireView = (view, label) => {
    if (!view) throw new Error(`applySlotOps: target is missing ${label} typed array view`);
    return view;
  };

  const writeF32 = (byteOffset, value) => {
    requireView(f32, 'f32');
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`applySlotOps: SET_F32 value must be a finite number, got ${value}`);
    if (byteOffset + 4 > f32.byteLength) throw new RangeError(`applySlotOps: f32 write at byteOffset ${byteOffset} out of bounds (${f32.byteLength})`);
    if (applying) {
      f32[byteOffset / 4] = value;
      pushDirty(viewBasePoolOffset + byteOffset, 4);
    }
  };

  const writeU32 = (byteOffset, value) => {
    requireView(u32, 'u32');
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`applySlotOps: SET_U32 value must be u32, got ${value}`);
    if (byteOffset + 4 > u32.byteLength) throw new RangeError(`applySlotOps: u32 write at byteOffset ${byteOffset} out of bounds (${u32.byteLength})`);
    if (applying) {
      u32[byteOffset / 4] = value >>> 0;
      pushDirty(viewBasePoolOffset + byteOffset, 4);
    }
  };

  const writeI32 = (byteOffset, value) => {
    const view = i32 || u32;
    requireView(view, 'i32');
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
      throw new RangeError(`applySlotOps: SET_I32 value must be i32, got ${value}`);
    }
    if (byteOffset + 4 > view.byteLength) throw new RangeError(`applySlotOps: i32 write at byteOffset ${byteOffset} out of bounds (${view.byteLength})`);
    if (applying) {
      view[byteOffset / 4] = i32 ? value : (value >>> 0);
      pushDirty(viewBasePoolOffset + byteOffset, 4);
    }
  };

  const writeU16Value = (byteOffset, value, signed = false) => {
    const view = signed ? (i16 || u16) : u16;
    requireView(view, signed ? 'u16/i16' : 'u16');
    const min = signed ? -0x8000 : 0;
    const max = signed ? 0x7fff : 0xffff;
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`applySlotOps: u16/i16 value out of range, got ${value}`);
    }
    if (byteOffset % 2 !== 0) throw new RangeError(`applySlotOps: u16 byteOffset ${byteOffset} is not 2-byte aligned`);
    if (byteOffset + 2 > view.byteLength) throw new RangeError(`applySlotOps: u16 write at byteOffset ${byteOffset} out of bounds (${view.byteLength})`);
    if (applying) {
      view[byteOffset / 2] = signed && !i16 ? value & 0xffff : value;
      pushDirty(viewBasePoolOffset + byteOffset, 2);
    }
  };

  const writeU8 = (byteOffset, value) => {
    requireView(u8, 'u8');
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError(`applySlotOps: u8 value out of range, got ${value}`);
    if (byteOffset + 1 > u8.byteLength) throw new RangeError(`applySlotOps: u8 write at byteOffset ${byteOffset} out of bounds (${u8.byteLength})`);
    if (applying) {
      u8[byteOffset] = value;
      pushDirty(viewBasePoolOffset + byteOffset, 1);
    }
  };

  const applyOne = (op) => {
    if (!op || (typeof op !== 'object' && !Array.isArray(op))) {
      throw new TypeError('applySlotOps: each op must be an array or object');
    }
    const code = Array.isArray(op) ? op[0] : (op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type));
    switch (code) {
      case SET_F32: {
        const byteOffset = resolveOpByteOffset(op, 4, viewBasePoolOffset);
        const value = Array.isArray(op) ? op[2] : op.value;
        writeF32(byteOffset, value);
        break;
      }
      case SET_U32: {
        const byteOffset = resolveOpByteOffset(op, 4, viewBasePoolOffset);
        const value = Array.isArray(op) ? op[2] : op.value;
        writeU32(byteOffset, value);
        break;
      }
      case SET_I32: {
        const byteOffset = resolveOpByteOffset(op, 4, viewBasePoolOffset);
        const value = Array.isArray(op) ? op[2] : op.value;
        writeI32(byteOffset, value);
        break;
      }
      case SET_VISIBLE: {
        let rawValue;
        if (Array.isArray(op)) {
          if (op.length < 3) throw new RangeError('applySlotOps: SET_VISIBLE array form requires all three elements [SET_VISIBLE, byteOffset, value]');
          rawValue = op[2];
        } else if (op.value !== undefined) {
          rawValue = op.value;
        } else if (op.visible !== undefined) {
          rawValue = op.visible;
        } else {
          rawValue = 1;
        }
        const value = typeof rawValue === 'boolean' ? (rawValue ? 1 : 0) : rawValue;
        if (value !== 0 && value !== 1) throw new RangeError(`applySlotOps: SET_VISIBLE value must be boolean or 0/1, got ${value}`);

        if (visible) {
          const bpe = visible.BYTES_PER_ELEMENT;
          let byteOffset;
          if (!Array.isArray(op) && op.index !== undefined) byteOffset = op.index * bpe;
          else byteOffset = Array.isArray(op) ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset);
          assertNonNegInt(byteOffset, 'SET_VISIBLE byteOffset');
          if (byteOffset % bpe !== 0) throw new RangeError(`SET_VISIBLE byteOffset ${byteOffset} is not ${bpe}-byte aligned`);
          if (byteOffset + bpe > visible.byteLength) throw new RangeError(`SET_VISIBLE write out of bounds at byteOffset ${byteOffset}`);
          if (applying) {
            visible[byteOffset / bpe] = value;
            pushDirty(visibleBasePoolOffset + byteOffset, bpe);
          }
          break;
        }

        const view = u16 || u32 || u8;
        requireView(view, 'visible/u16/u32/u8');
        const bpe = view.BYTES_PER_ELEMENT;
        let byteOffset;
        if (!Array.isArray(op) && op.index !== undefined) byteOffset = op.index * bpe;
        else byteOffset = Array.isArray(op) ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset);
        assertNonNegInt(byteOffset, 'SET_VISIBLE byteOffset');
        if (byteOffset % bpe !== 0) throw new RangeError(`SET_VISIBLE byteOffset ${byteOffset} is not ${bpe}-byte aligned`);
        if (byteOffset + bpe > view.byteLength) throw new RangeError(`SET_VISIBLE write out of bounds at byteOffset ${byteOffset}`);
        if (applying) {
          view[byteOffset / bpe] = value;
          pushDirty(viewBasePoolOffset + byteOffset, bpe);
        }
        break;
      }
      case APPLY_STATE_PATCH: {
        let table;
        let basePoolOffset = 0;
        if (Array.isArray(op)) {
          if (op[1] != null && typeof op[1][Symbol.iterator] === 'function') {
            table = op[1];
          } else {
            basePoolOffset = op[1] === undefined ? 0 : op[1];
            table = op[2];
          }
        } else {
          table = op.patches !== undefined ? op.patches : (op.patchTable !== undefined ? op.patchTable : (op.table !== undefined ? op.table : op.patch));
          basePoolOffset = op.instanceByteOffset !== undefined ? op.instanceByteOffset : (op.baseByteOffset !== undefined ? op.baseByteOffset : 0);
        }
        if (!table || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') {
          throw new TypeError('applySlotOps: APPLY_STATE_PATCH requires a patch table');
        }
        assertNonNegInt(basePoolOffset, 'APPLY_STATE_PATCH basePoolOffset');

        for (const entry of table) {
          let slotByteOffsetInPool;
          let valueType;
          let value;
          if (Array.isArray(entry)) {
            [slotByteOffsetInPool, valueType, value] = entry;
          } else if (entry && typeof entry === 'object') {
            slotByteOffsetInPool = entry.slotByteOffsetInPool !== undefined
              ? entry.slotByteOffsetInPool
              : (entry.byteOffsetInPool !== undefined ? entry.byteOffsetInPool : (entry.byteOffset !== undefined ? entry.byteOffset : entry.offset));
            valueType = entry.valueType !== undefined ? entry.valueType : (entry.type !== undefined ? entry.type : entry.kind);
            value = entry.value;
          } else {
            throw new TypeError('applySlotOps: invalid patch table entry');
          }
          assertNonNegInt(slotByteOffsetInPool, 'patch slotByteOffsetInPool');
          const poolByteOffset = basePoolOffset + slotByteOffsetInPool;
          const viewByteOffset = poolByteOffset - viewBasePoolOffset;
          assertNonNegInt(viewByteOffset, 'patch byteOffset relative to target views');

          const typeName = normalizeValueType(valueType);
          if (typeName === 'f32') {
            if (viewByteOffset % 4 !== 0) throw new RangeError(`patch f32 offset ${viewByteOffset} is not 4-byte aligned`);
            writeF32(viewByteOffset, value);
          } else if (typeName === 'u32') {
            if (viewByteOffset % 4 !== 0) throw new RangeError(`patch u32 offset ${viewByteOffset} is not 4-byte aligned`);
            writeU32(viewByteOffset, value);
          } else if (typeName === 'i32') {
            if (viewByteOffset % 4 !== 0) throw new RangeError(`patch i32 offset ${viewByteOffset} is not 4-byte aligned`);
            writeI32(viewByteOffset, value);
          } else if (typeName === 'u16') {
            writeU16Value(viewByteOffset, value, false);
          } else if (typeName === 'i16') {
            writeU16Value(viewByteOffset, value, true);
          } else if (typeName === 'u8') {
            writeU8(viewByteOffset, value);
          }
        }
        break;
      }
      default:
        throw new Error(`applySlotOps: unknown slot opcode ${String(code)}`);
    }
  };

  const opList = Array.isArray(ops) ? ops : Array.from(ops);
  applying = false;
  for (const op of opList) applyOne(op);
  applying = true;
  for (const op of opList) applyOne(op);
  return dirty;
}

export function normalizeDirtyRange(item) {
  if (item == null) throw new TypeError('mergeDirtyRanges: range entry must not be null/undefined');
  if (typeof item !== 'object') throw new TypeError('mergeDirtyRanges: range entry must be an array or object');
  let start;
  let end;
  if (Array.isArray(item)) {
    start = item[0];
    end = item[1];
  } else {
    start = item.start !== undefined ? item.start : (item.startByte !== undefined ? item.startByte : item.from);
    end = item.end !== undefined ? item.end : (item.endByte !== undefined ? item.endByte : item.to);
    if (start === undefined && item.byteOffset !== undefined && item.byteLength !== undefined) {
      start = item.byteOffset;
      end = item.byteOffset + item.byteLength;
    }
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    throw new RangeError(`mergeDirtyRanges: invalid range [${start}, ${end})`);
  }
  return [start, end];
}

export function mergeDirtyRanges(ranges) {
  if (ranges == null) return [];
  if (typeof ranges === 'string') throw new TypeError('mergeDirtyRanges: expected an iterable of ranges');
  if (typeof ranges[Symbol.iterator] !== 'function') throw new TypeError('mergeDirtyRanges: expected an iterable of ranges');
  const input = Array.isArray(ranges) ? ranges : Array.from(ranges);
  let asTuples = false;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] != null) {
      asTuples = Array.isArray(input[i]);
      break;
    }
  }

  const intervals = [];
  let sorted = true;
  for (let i = 0; i < input.length; i += 1) {
    const interval = normalizeDirtyRange(input[i]);
    if (interval[1] > interval[0]) {
      if (sorted && intervals.length > 0) {
        const prev = intervals[intervals.length - 1];
        if (prev[0] > interval[0] || (prev[0] === interval[0] && prev[1] > interval[1])) sorted = false;
      }
      intervals.push(interval);
    }
  }

  if (!sorted && intervals.length > 1) {
    intervals.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  }
  let outCount = 0;
  for (let i = 0; i < intervals.length; i += 1) {
    const interval = intervals[i];
    if (outCount > 0) {
      const last = intervals[outCount - 1];
      if (interval[0] <= last[1]) {
        if (interval[1] > last[1]) last[1] = interval[1];
        continue;
      }
    }
    intervals[outCount] = interval;
    outCount += 1;
  }
  intervals.length = outCount;

  if (asTuples) return intervals;
  return intervals.map(([start, end]) => ({ start, end }));
}

export function cloneInstanceBlock(srcF32, srcU32) {
  const isF32 = srcF32 instanceof Float32Array || Object.prototype.toString.call(srcF32) === '[object Float32Array]';
  const isU32 = srcU32 instanceof Uint32Array || Object.prototype.toString.call(srcU32) === '[object Uint32Array]';
  if (!isF32 || !isU32) throw new TypeError('cloneInstanceBlock: expected (Float32Array, Uint32Array)');
  const f32 = new Float32Array(srcF32.length);
  f32.set(srcF32);
  const u32 = new Uint32Array(srcU32.length);
  u32.set(srcU32);
  return { f32, u32 };
}
