import {
  APPLY_STATE_PATCH,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
  applySlotOps,
} from '../ir/slots.mjs';
import { DirtyTracker } from './dirty.mjs';
import {
  FIELD_TYPES,
  FIELD_SIZES,
  buildRegionTarget,
  extractApplyStatePatchOperand,
  parsePatchEntry,
  resolveByteOffsetOperand,
  resolveOpcodeCode,
  resolveVisibilityOperand,
  validateFieldValue,
} from './templates.mjs';

function createEmptyRecord(slotIndex) {
  return {
    slotIndex,
    slotId: 0,
    templateId: null,
    template: null,
    alive: false,
    views: null,
    viewTemplate: null,
    dirty: new DirtyTracker(),
    scratchDirty: [],
    slotText: [],
    g0: { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: false },
  };
}

function absorbScratchDirty(record) {
  const scratch = record.scratchDirty;
  for (let i = 0; i < scratch.length; i += 1) {
    const item = scratch[i];
    if (Array.isArray(item)) {
      record.dirty.addFieldRange(item[0], item[1]);
    } else if (item && typeof item === 'object') {
      record.dirty.addFieldRange(item.start, item.end);
    } else {
      throw new Error('InstanceStore: applySlotOps produced an invalid dirty range');
    }
  }
  scratch.length = 0;
}

function buildFieldOp(field, value) {
  if (field.type === 'f32') return [SET_F32, field.offset, value];
  if (field.type === 'u32') return [SET_U32, field.offset, value];
  if (field.type === 'i32') return [SET_I32, field.offset, value];
  return [APPLY_STATE_PATCH, [[field.blockOffset, field.type, value]]];
}

// M325: cold batch slot-write fast path. All-or-nothing gate: every op must be
// an array-form SET_F32/SET_U32/SET_I32/SET_VISIBLE targeting a declared field
// (SET_VISIBLE only the flag field) with a validateFieldValue-clean value.
// Any deviation returns null and the caller runs the original generic path,
// which reproduces the exact error type/message. On success the caller writes
// views directly (no per-op arrays, no applySlotOps double pass) and records
// dirty ranges in the generic path's FIELD_TYPES group order, so slot bytes
// and raw/merged dirty ranges stay identical to base.
const FAST_REGION_BY_CODE = { [SET_F32]: 'f32', [SET_U32]: 'u32', [SET_I32]: 'i32' };
const FAST_REGION_SIZE = { f32: 4, u32: 4, i32: 4, u16: 2 };

function fastValidate(type, value) {
  if (type === 'f32') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const rounded = Math.fround(value);
    return Number.isFinite(rounded) ? rounded : null;
  }
  if (type === 'u32') {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? (value === 0 ? 0 : value) : null;
  }
  if (type === 'i32') {
    return Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff ? (value === 0 ? 0 : value) : null;
  }
  if (type === 'u16') {
    return Number.isInteger(value) && value >= 0 && value <= 0xffff ? (value === 0 ? 0 : value) : null;
  }
  return null;
}

function tryFastWriteSlotOps(record, ops) {
  const template = record.template;
  const views = record.views;
  const byRegionOffset = template.fieldByRegionOffset;
  const prepared = [];
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    if (!Array.isArray(op) || op.length !== 3) return null;
    const code = op[0];
    const offset = op[1];
    if (!Number.isInteger(offset) || offset < 0) return null;
    if (code === SET_VISIBLE) {
      const rawValue = op[2];
      let value;
      if (typeof rawValue === 'boolean') value = rawValue ? 1 : 0;
      else if (rawValue === 0 || rawValue === 1) value = rawValue;
      else return null;
      if (offset % 2 !== 0 || offset + 2 > template.regions.u16.bytes) return null;
      const field = byRegionOffset.get(`u16:${offset}`);
      if (!field || field.name !== template.visibleFlagField.name) return null;
      prepared.push({ region: 'u16', index: field.index, value, blockOffset: field.blockOffset });
    } else {
      const region = FAST_REGION_BY_CODE[code];
      if (!region) return null;
      if (offset % FAST_REGION_SIZE[region] !== 0 || offset + 4 > template.regions[region].bytes) return null;
      const field = byRegionOffset.get(`${region}:${offset}`);
      if (!field) return null;
      const value = fastValidate(region, op[2]);
      if (value === null) return null;
      prepared.push({ region, index: field.index, value, blockOffset: field.blockOffset });
    }
  }
  for (let i = 0; i < prepared.length; i += 1) {
    const p = prepared[i];
    views[p.region][p.index] = p.value;
  }
  for (let r = 0; r < FIELD_TYPES.length; r += 1) {
    const region = FIELD_TYPES[r];
    if (region === 'u8') continue;
    const size = FAST_REGION_SIZE[region];
    for (let i = 0; i < prepared.length; i += 1) {
      const p = prepared[i];
      if (p.region !== region) continue;
      record.dirty.addFieldRange(p.blockOffset, p.blockOffset + size);
    }
  }
  return prepared.length;
}

export class InstanceStore {
  constructor(registry) {
    if (!registry || typeof registry.get !== 'function') {
      throw new TypeError('InstanceStore: a template registry with get(templateId) is required');
    }
    this._registry = registry;
    this._records = [];
    this._freeList = [];
    this._nextSlotId = 1;
  }

  get mountedCount() {
    let count = 0;
    for (const record of this._records) {
      if (record.alive) count += 1;
    }
    return count;
  }

  _prepareRecord(record, template) {
    if (record.viewTemplate !== template || record.views === null) {
      record.views = {
        f32: new Float32Array(template.regions.f32.count),
        u32: new Uint32Array(template.regions.u32.count),
        i32: new Int32Array(template.regions.i32.count),
        u16: new Uint16Array(template.regions.u16.count),
        u8: new Uint8Array(template.regions.u8.count),
      };
      record.viewTemplate = template;
    }
    if (record.slotText.length !== template.slots.length) {
      record.slotText = new Array(template.slots.length).fill(null);
    } else {
      record.slotText.fill(null);
    }
    record.scratchDirty.length = 0;
  }

  _resetViewsFromDefaults(record, template) {
    record.views.f32.set(template.defaults.f32);
    record.views.u32.set(template.defaults.u32);
    record.views.i32.set(template.defaults.i32);
    record.views.u16.set(template.defaults.u16);
    record.views.u8.set(template.defaults.u8);
  }

  _releaseFailedMount(record) {
    record.alive = false;
    record.slotId = 0;
    record.template = null;
    record.templateId = null;
    record.dirty.clear();
    record.scratchDirty.length = 0;
    if (record.slotText.length > 0) record.slotText.fill(null);
    this._freeList.push(record.slotIndex);
  }

  mountInstance(templateId, initialSlotValues) {
    const template = this._registry.get(templateId);
    let slotIndex;
    if (this._freeList.length > 0) {
      slotIndex = this._freeList.pop();
    } else {
      slotIndex = this._records.length;
      this._records.push(createEmptyRecord(slotIndex));
    }
    const record = this._records[slotIndex];
    this._prepareRecord(record, template);
    this._resetViewsFromDefaults(record, template);
    const slotId = this._nextSlotId;
    this._nextSlotId += 1;
    record.slotId = slotId;
    record.templateId = template.templateId;
    record.template = template;
    record.alive = true;
    record.dirty.clear();
    record.scratchDirty.length = 0;
    record.g0 = { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: true };

    const handle = Object.freeze({
      slotId,
      templateId: template.templateId,
      slotIndex,
      store: this,
    });

    if (initialSlotValues !== undefined && initialSlotValues !== null) {
      if (typeof initialSlotValues !== 'object' || Array.isArray(initialSlotValues)) {
        this._releaseFailedMount(record);
        throw new TypeError('mountInstance: initialSlotValues must be a plain object of fieldName -> value');
      }
      try {
        const keys = Object.keys(initialSlotValues);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
          const field = template.fieldMap.get(key);
          if (!field) {
            throw new Error(`mountInstance: unknown field '${key}' for template '${template.templateId}'`);
          }
          // M325: inline fast validate for the mount shape; any value the fast
          // check cannot prove delegates to validateFieldValue, which throws
          // the identical error (and normalizes -0 to 0 for integer types).
          const rawValue = initialSlotValues[key];
          const fast = fastValidate(field.type, rawValue);
          const normalized = fast !== null ? fast : validateFieldValue(field, rawValue, `mountInstance field '${key}'`);
          record.views[field.type][field.index] = normalized;
        }
      } catch (err) {
        this._releaseFailedMount(record);
        throw err;
      }
    }
    record.dirty.clear();
    return handle;
  }

  _requireRecord(handle) {
    if (!handle || typeof handle !== 'object' || handle.store !== this
      || !Number.isInteger(handle.slotIndex) || !Number.isInteger(handle.slotId)) {
      throw new TypeError('InstanceStore: invalid instance handle');
    }
    const record = this._records[handle.slotIndex];
    if (!record || !record.alive || record.slotId !== handle.slotId || record.templateId !== handle.templateId) {
      throw new Error(`InstanceStore: stale or unmounted handle (slotId ${handle.slotId})`);
    }
    return record;
  }

  unmountInstance(handle) {
    const record = this._requireRecord(handle);
    const originalSlotId = record.slotId;
    record.alive = false;
    record.slotId = 0;
    record.template = null;
    record.templateId = null;
    if (record.views) {
      record.views.f32.fill(0);
      record.views.u32.fill(0);
      record.views.i32.fill(0);
      record.views.u16.fill(0);
      record.views.u8.fill(0);
    }
    record.dirty.clear();
    record.scratchDirty.length = 0;
    if (record.slotText.length > 0) record.slotText.fill(null);
    record.g0 = { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: false };
    this._freeList.push(record.slotIndex);
    return { slotId: originalSlotId, slotIndex: record.slotIndex };
  }

  getInstanceView(handle) {
    return this._requireRecord(handle).views;
  }

  getTemplate(handle) {
    return this._requireRecord(handle).template;
  }

  getG0State(handle) {
    return this._requireRecord(handle).g0;
  }

  _readFieldFromRecord(record, field) {
    return record.views[field.type][field.index];
  }

  _requireField(record, fieldName) {
    const field = record.template.fieldMap.get(fieldName);
    if (!field) {
      throw new Error(`InstanceStore: unknown field '${fieldName}' for template '${record.template.templateId}'`);
    }
    return field;
  }

  readField(handle, fieldName) {
    const record = this._requireRecord(handle);
    if (typeof fieldName !== 'string' || fieldName.length === 0) {
      throw new TypeError('readField: fieldName must be a non-empty string');
    }
    const field = this._requireField(record, fieldName);
    return this._readFieldFromRecord(record, field);
  }

  _requireFieldByTypeOffset(handle, fieldType, offset) {
    const record = this._requireRecord(handle);
    if (!FIELD_TYPES.includes(fieldType)) {
      throw new Error(`InstanceStore: unsupported field type '${String(fieldType)}'`);
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`InstanceStore: offset must be a non-negative integer, got ${offset}`);
    }
    const field = record.template.fieldByRegionOffset.get(`${fieldType}:${offset}`);
    if (!field) {
      throw new RangeError(`InstanceStore: no declared '${fieldType}' field at offset ${offset} in template '${record.template.templateId}'`);
    }
    return { record, field };
  }

  readFieldByOffset(handle, fieldType, offset) {
    const { record, field } = this._requireFieldByTypeOffset(handle, fieldType, offset);
    return this._readFieldFromRecord(record, field);
  }

  writeField(handle, fieldName, value) {
    const record = this._requireRecord(handle);
    if (typeof fieldName !== 'string' || fieldName.length === 0) {
      throw new TypeError('writeField: fieldName must be a non-empty string');
    }
    const field = this._requireField(record, fieldName);
    const normalized = validateFieldValue(field, value, `writeField '${fieldName}'`);
    const current = record.views[field.type][field.index];
    if (Object.is(current, normalized)) {
      return {
        changed: false,
        field: field.name,
        fieldType: field.type,
        byteOffset: field.offset,
        blockOffset: field.blockOffset,
        writes: 0,
        dirtyRanges: record.dirty.snapshot().dirtyRanges,
      };
    }
    const result = this.writeSlotOps(handle, [buildFieldOp(field, normalized)]);
    return {
      changed: true,
      field: field.name,
      fieldType: field.type,
      byteOffset: field.offset,
      blockOffset: field.blockOffset,
      writes: result.writes,
      dirtyRanges: result.dirtyRanges,
    };
  }

  writeFieldByOffset(handle, fieldType, offset, value) {
    const { field } = this._requireFieldByTypeOffset(handle, fieldType, offset);
    return this.writeField(handle, field.name, value);
  }

  writeSlotOps(handle, ops) {
    const record = this._requireRecord(handle);
    if (ops == null || typeof ops === 'string' || typeof ops[Symbol.iterator] !== 'function') {
      throw new TypeError('writeSlotOps: ops must be an iterable of slot ops');
    }
    // M325 fast path: array ops only (the cold-mount shape). Non-array
    // iterables keep the generic path below with identical semantics.
    if (Array.isArray(ops)) {
      const fastWrites = tryFastWriteSlotOps(record, ops);
      if (fastWrites !== null) {
        return {
          changed: fastWrites > 0,
          writes: fastWrites,
          appliedOps: fastWrites,
          dirtyRanges: record.dirty.snapshot().dirtyRanges,
        };
      }
    }
    const template = record.template;
    const groups = new Map();
    let writeCount = 0;

    const ensureGroup = (region) => {
      let group = groups.get(region);
      if (!group) {
        group = { region, base: template.regions[region].base, ops: [] };
        groups.set(region, group);
      }
      return group;
    };

    let opIndex = 0;
    for (const op of ops) {
      const label = `writeSlotOps[${opIndex}]`;
      const code = resolveOpcodeCode(op, label);
      if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
        const region = code === SET_F32 ? 'f32' : (code === SET_U32 ? 'u32' : 'i32');
        const offset = resolveByteOffsetOperand(op, 4, label);
        if (offset + 4 > template.regions[region].bytes) {
          throw new RangeError(`${label}: write at byteOffset ${offset} out of bounds for '${region}' region (${template.regions[region].bytes} bytes)`);
        }
        const field = template.fieldByRegionOffset.get(`${region}:${offset}`);
        if (!field) {
          throw new RangeError(`${label}: no declared '${region}' field at byteOffset ${offset}`);
        }
        const rawValue = Array.isArray(op) ? op[2] : op.value;
        const value = validateFieldValue(field, rawValue, label);
        ensureGroup(region).ops.push([code, field.offset, value]);
        writeCount += 1;
      } else if (code === SET_VISIBLE) {
        const { byteOffset, value } = resolveVisibilityOperand(op, label);
        if (byteOffset + 2 > template.regions.u16.bytes) {
          throw new RangeError(`${label}: SET_VISIBLE at byteOffset ${byteOffset} out of bounds for 'u16' region (${template.regions.u16.bytes} bytes)`);
        }
        const field = template.fieldByRegionOffset.get(`u16:${byteOffset}`);
        if (!field) {
          throw new RangeError(`${label}: no declared 'u16' field at byteOffset ${byteOffset}`);
        }
        if (field.name !== template.visibleFlagField.name) {
          throw new Error(`${label}: SET_VISIBLE must target '${template.visibleFlagField.name}', got '${field.name}'`);
        }
        ensureGroup('u16').ops.push([SET_VISIBLE, field.offset, value]);
        writeCount += 1;
      } else if (code === APPLY_STATE_PATCH) {
        const { table, basePoolOffset } = extractApplyStatePatchOperand(op, label);
        let entryIndex = 0;
        for (const entry of table) {
          const entryLabel = `${label}.table[${entryIndex}]`;
          const parsed = parsePatchEntry(entry, basePoolOffset, entryLabel);
          if (parsed.blockOffset >= template.blockBytes) {
            throw new RangeError(`${entryLabel}: blockOffset ${parsed.blockOffset} outside instance block [0, ${template.blockBytes})`);
          }
          const field = template.fieldByBlockOffset.get(parsed.blockOffset);
          if (!field) {
            throw new RangeError(`${entryLabel}: no declared field at blockOffset ${parsed.blockOffset}`);
          }
          if (parsed.valueTypeName !== field.type) {
            throw new RangeError(`${entryLabel}: valueType '${parsed.valueTypeName}' does not match field '${field.name}' type '${field.type}'`);
          }
          const value = validateFieldValue(field, parsed.value, entryLabel);
          ensureGroup(field.type).ops.push([APPLY_STATE_PATCH, [[parsed.blockOffset, field.type, value]]]);
          writeCount += 1;
          entryIndex += 1;
        }
      }
      opIndex += 1;
    }

    let appliedOps = 0;
    for (const region of FIELD_TYPES) {
      const group = groups.get(region);
      if (!group || group.ops.length === 0) continue;
      const target = buildRegionTarget(record.views, region, group.base);
      applySlotOps(target, group.ops, record.scratchDirty);
      absorbScratchDirty(record);
      appliedOps += group.ops.length;
    }

    return {
      changed: writeCount > 0,
      writes: writeCount,
      appliedOps,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
    };
  }

  applyCompiledBatches(handle, batches) {
    const record = this._requireRecord(handle);
    const template = record.template;
    if (!Array.isArray(batches)) {
      throw new TypeError('applyCompiledBatches: batches must be an array');
    }
    const prepared = [];
    let writes = 0;
    for (let i = 0; i < batches.length; i += 1) {
      const batch = batches[i];
      if (!batch || typeof batch !== 'object' || !Array.isArray(batch.ops)) {
        throw new TypeError(`applyCompiledBatches: invalid batch at index ${i}`);
      }
      const region = batch.region;
      if (!FIELD_TYPES.includes(region)) {
        throw new Error(`applyCompiledBatches: invalid batch region '${String(region)}'`);
      }
      const viewKey = batch.viewKey || region;
      const target = buildRegionTarget(record.views, viewKey, batch.poolByteOffset);
      const validationViews = {
        f32: record.views.f32.slice(),
        u32: record.views.u32.slice(),
        i32: record.views.i32.slice(),
        u16: record.views.u16.slice(),
        u8: record.views.u8.slice(),
      };
      const validationTarget = buildRegionTarget(validationViews, viewKey, batch.poolByteOffset);
      const validationScratch = [];
      applySlotOps(validationTarget, batch.ops, validationScratch);
      if (viewKey !== region) {
        throw new Error(`applyCompiledBatches: batch viewKey '${String(viewKey)}' does not match region '${region}'`);
      }
      const regionBase = template.regions[region].base;
      if (batch.poolByteOffset !== regionBase) {
        throw new RangeError(`applyCompiledBatches: batch poolByteOffset ${String(batch.poolByteOffset)} does not match '${region}' region base ${regionBase}`);
      }
      prepared.push({ batch, target, viewKey });
      writes += batch.writeCount === undefined ? batch.ops.length : batch.writeCount;
    }
    const savedViews = {
      f32: record.views.f32.slice(),
      u32: record.views.u32.slice(),
      i32: record.views.i32.slice(),
      u16: record.views.u16.slice(),
      u8: record.views.u8.slice(),
    };
    const savedDirty = record.dirty.snapshot();
    const savedRawRanges = record.dirty.fieldRanges.slice();
    try {
      for (const item of prepared) {
        applySlotOps(item.target, item.batch.ops, record.scratchDirty);
        absorbScratchDirty(record);
      }
    } catch (err) {
      record.views.f32.set(savedViews.f32);
      record.views.u32.set(savedViews.u32);
      record.views.i32.set(savedViews.i32);
      record.views.u16.set(savedViews.u16);
      record.views.u8.set(savedViews.u8);
      record.dirty.clear();
      record.dirty.flags = savedDirty.flags;
      record.dirty.counts.layout = savedDirty.counts.layout;
      record.dirty.counts.geom = savedDirty.counts.geom;
      record.dirty.counts.field = savedDirty.counts.field;
      record.dirty.fieldRanges.push(...savedRawRanges);
      record.scratchDirty.length = 0;
      throw err;
    }
    return {
      writes,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
    };
  }

  getDirty(handle) {
    return this._requireRecord(handle).dirty.snapshot();
  }

  takeDirty(handle) {
    return this._requireRecord(handle).dirty.take();
  }

  clearDirty(handle) {
    this._requireRecord(handle).dirty.clear();
    return this;
  }
}

export function resolveHandleRecord(handle) {
  if (!handle || typeof handle !== 'object' || !handle.store || typeof handle.store._requireRecord !== 'function') {
    throw new TypeError('resolveHandleRecord: expected an instance handle created by InstanceStore');
  }
  return handle.store._requireRecord(handle);
}

export function createInstanceStore(registry) {
  return new InstanceStore(registry);
}

export function mountInstance(store, templateId, initialSlotValues) {
  if (!store || typeof store.mountInstance !== 'function') throw new TypeError('mountInstance: store is required');
  return store.mountInstance(templateId, initialSlotValues);
}

export function unmountInstance(store, handle) {
  if (!store || typeof store.unmountInstance !== 'function') throw new TypeError('unmountInstance: store is required');
  return store.unmountInstance(handle);
}

export function getInstanceView(store, handle) {
  if (!store || typeof store.getInstanceView !== 'function') throw new TypeError('getInstanceView: store is required');
  return store.getInstanceView(handle);
}

export { FIELD_SIZES };
