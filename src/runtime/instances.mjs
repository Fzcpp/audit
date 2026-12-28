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

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString/[Symbol.toPrimitive] can throw
// anything. The caller's contract error must win, never the host error.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function invalidHandleError() {
  return new TypeError('InstanceStore: invalid instance handle');
}

// validateFieldValue interpolates rejected values with `${value}`, which
// itself throws on hostile objects (null-prototype, throwing
// toString/[Symbol.toPrimitive]). Pre-screen the JS type here so the
// contract RangeError is built from describeValue instead; numbers fall
// through to validateFieldValue untouched, keeping every established
// message and error type byte-identical for non-hostile values.
const INTEGER_RANGES = {
  u32: '[0, 4294967295]',
  i32: '[-2147483648, 2147483647]',
  u16: '[0, 65535]',
  u8: '[0, 255]',
};

function validateFieldValueSafe(field, value, label) {
  if (typeof value !== 'number') {
    const name = `${label} ('${field.name}')`;
    if (field.type === 'f32') {
      throw new TypeError(`${name}: expected f32 number, got ${typeof value}`);
    }
    const range = INTEGER_RANGES[field.type];
    if (range !== undefined) {
      throw new RangeError(`${name}: expected ${field.type} integer in ${range}, got ${describeValue(value)}`);
    }
  }
  return validateFieldValue(field, value, label);
}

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
  let opCount;
  try {
    opCount = ops.length;
  } catch {
    // A revoked Proxy or a throwing `length` trap must not leak the host
    // error mid-batch: bail to the generic path, which re-reads the input
    // through its own contract checks and keeps the visible/dirty state
    // untouched for every not-yet-applied op.
    return null;
  }
  for (let i = 0; i < opCount; i += 1) {
    let op;
    try {
      op = ops[i];
    } catch {
      return null;
    }
    if (!Array.isArray(op) || op.length !== 3) return null;
    let code;
    let offset;
    let rawValue;
    try {
      code = op[0];
      offset = op[1];
      rawValue = op[2];
    } catch {
      return null;
    }
    if (!Number.isInteger(offset) || offset < 0) return null;
    if (code === SET_VISIBLE) {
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
      const value = fastValidate(region, rawValue);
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
    let getFn;
    try {
      // A single read: a throwing accessor or a revoked Proxy must surface as
      // the contract TypeError, never the host error, and may not remap the
      // method between the check and the store.
      getFn = registry && !Array.isArray(registry) ? registry.get : null;
    } catch {
      getFn = null;
    }
    if (typeof getFn !== 'function') {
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
    // Resolve the template before allocating any slot: a registry whose get
    // reads a hostile templateId (throwing getter, revoked Proxy) must not
    // burn a record or a slotId, and the host error must not leak past the
    // registry's own contract. The registry already throws the established
    // TypeError/Error for bad ids; only a value the registry itself cannot
    // read is remapped to that same TypeError text.
    let template;
    try {
      template = this._registry.get(templateId);
    } catch (err) {
      const msg = err && typeof err.message === 'string' ? err.message : '';
      const isRegistryContract = msg.startsWith('template registry: templateId must be a non-empty string')
        || msg.startsWith("template registry: unknown template '");
      if (!isRegistryContract) {
        throw new TypeError('template registry: templateId must be a non-empty string');
      }
      throw err;
    }
    let slotIndex;
    if (this._freeList.length > 0) {
      slotIndex = this._freeList.pop();
    } else {
      slotIndex = this._records.length;
      this._records.push(createEmptyRecord(slotIndex));
    }
    const record = this._records[slotIndex];
    // Snapshot template.templateId exactly once, before any host operation
    // on the template past the registry's contract: a throwing accessor
    // must not leak past the contract either, and a flip-flop getter must
    // not let the record, the handle, and the registry disagree about the
    // id they were bound with.
    let resolvedTemplateId;
    try {
      resolvedTemplateId = template && typeof template === 'object' ? template.templateId : undefined;
    } catch {
      this._releaseFailedMount(record);
      throw new TypeError('mountInstance: template resolution failed');
    }
    if (typeof resolvedTemplateId !== 'string' || resolvedTemplateId.length === 0) {
      this._releaseFailedMount(record);
      throw new TypeError('mountInstance: template resolution failed');
    }
    try {
      this._prepareRecord(record, template);
      this._resetViewsFromDefaults(record, template);
    } catch (err) {
      // A hostile template (throwing regions/defaults/slots accessor, a
      // revoking Proxy) can throw mid-allocation, before the slotId is
      // burned. Release the slot exactly once and rethrow untouched: the
      // slot stays recyclable, no public record is half-alive, and the
      // same template failing N times burns N slots that all come back -
      // never N orphaned records. The id is not burned here: it was never
      // handed out, so no handle can alias it.
      this._releaseFailedMount(record);
      throw err;
    }
    const slotId = this._nextSlotId;
    this._nextSlotId += 1;
    record.slotId = slotId;
    record.templateId = resolvedTemplateId;
    record.template = template;
    record.alive = true;
    record.dirty.clear();
    record.scratchDirty.length = 0;
    record.g0 = { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: true };

    const handle = Object.freeze({
      slotId,
      templateId: resolvedTemplateId,
      slotIndex,
      store: this,
    });

    if (initialSlotValues !== undefined && initialSlotValues !== null) {
      // Classify the input without ever touching a hostile value first.
      // The accepted shapes are exactly the established ones: a plain
      // object (Object.prototype or null prototype), or an ordinary
      // object whose inherited properties Object.keys ignores - the
      // own-property contract pinned by the invariant tests. A Proxy
      // whose traps throw and a revoked Proxy must surface as the
      // plain-object contract TypeError below, never the host error
      // text. The prototype read is the first host operation on the
      // value, so it runs in its own try/catch (a revoked Proxy throws
      // there, before Array.isArray or Object.keys can); every later
      // host operation (Array.isArray, Object.keys) is likewise wrapped
      // so no host text can reach the caller through the rethrow below.
      let isAcceptedShape;
      try {
        const proto = Object.getPrototypeOf(initialSlotValues);
        isAcceptedShape = proto === null
          || proto === Object.prototype
          || !Array.isArray(initialSlotValues);
      } catch {
        isAcceptedShape = false;
      }
      if (typeof initialSlotValues !== 'object' || !isAcceptedShape) {
        this._releaseFailedMount(record);
        throw new TypeError('mountInstance: initialSlotValues must be a plain object of fieldName -> value');
      }
      let keys;
      try {
        keys = Object.keys(initialSlotValues);
      } catch {
        this._releaseFailedMount(record);
        throw new TypeError('mountInstance: initialSlotValues must be a plain object of fieldName -> value');
      }
      try {
        // Snapshot every declared value first (one read per key, in
        // Object.keys order exactly as before). A throwing getter or a
        // revoked Proxy then rejects the whole mount before any view is
        // written, and can never remap a value between validation and the
        // store. Unknown keys reject with the established message before
        // their value is read.
        const entries = [];
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
          const field = template.fieldMap.get(key);
          if (!field) {
            throw new Error(`mountInstance: unknown field '${key}' for template '${template.templateId}'`);
          }
          entries.push([field, initialSlotValues[key]]);
        }
        for (let i = 0; i < entries.length; i += 1) {
          const field = entries[i][0];
          const rawValue = entries[i][1];
          // M325: inline fast validate for the mount shape; any value the fast
          // check cannot prove delegates to validateFieldValue, which throws
          // the identical error (and normalizes -0 to 0 for integer types).
          const fast = fastValidate(field.type, rawValue);
          const normalized = fast !== null ? fast : validateFieldValueSafe(field, rawValue, `mountInstance field '${field.name}'`);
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
    // Snapshot each handle field exactly once. A throwing accessor, a
    // throwing Proxy trap, or a revoked Proxy must surface as the contract
    // TypeError below, never the host error; a flip-flop getter must not
    // remap store/slotIndex/slotId between the checks and the record fetch.
    let handleStore;
    let slotIndex;
    let slotId;
    let handleTemplateId;
    try {
      if (!handle || typeof handle !== 'object') throw invalidHandleError();
      handleStore = handle.store;
      slotIndex = handle.slotIndex;
      slotId = handle.slotId;
      handleTemplateId = handle.templateId;
    } catch {
      throw invalidHandleError();
    }
    if (handleStore !== this
      || !Number.isInteger(slotIndex) || slotIndex < 0
      || !Number.isInteger(slotId)) {
      throw invalidHandleError();
    }
    const record = slotIndex < this._records.length ? this._records[slotIndex] : undefined;
    if (!record || !record.alive || record.slotId !== slotId || record.templateId !== handleTemplateId) {
      throw new Error(`InstanceStore: stale or unmounted handle (slotId ${describeValue(slotId)})`);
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
    // Snapshot, not the live record: geometry mutations flow through
    // geometry.mjs helpers on the internal record, and the existing
    // canUseG0(getG0State(h), guard) shape comparison keeps working on the
    // copy. Mutating the result must not reconfigure the stored baseline.
    const g0 = this._requireRecord(handle).g0;
    return {
      offsetX: g0.offsetX,
      offsetY: g0.offsetY,
      metricsRev: g0.metricsRev,
      rootPx: g0.rootPx,
      valid: g0.valid,
    };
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
      throw new Error(`InstanceStore: unsupported field type '${describeValue(fieldType)}'`);
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`InstanceStore: offset must be a non-negative integer, got ${describeValue(offset)}`);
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
    const normalized = validateFieldValueSafe(field, value, `writeField '${fieldName}'`);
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
    let iteratorFn;
    try {
      iteratorFn = ops == null || typeof ops === 'string' ? null : ops[Symbol.iterator];
    } catch {
      iteratorFn = null;
    }
    if (typeof iteratorFn !== 'function') {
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
        let rawValue;
        try {
          rawValue = Array.isArray(op) ? op[2] : op.value;
        } catch (err) {
          throw new TypeError(`${label}: op must be an array or object`);
        }
        const value = validateFieldValueSafe(field, rawValue, label);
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
          const value = validateFieldValueSafe(field, parsed.value, entryLabel);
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
      let batch;
      try {
        batch = batches[i];
      } catch {
        throw new TypeError(`applyCompiledBatches: invalid batch at index ${i}`);
      }
      let batchOps;
      try {
        batchOps = batch && typeof batch === 'object' ? batch.ops : undefined;
      } catch {
        batchOps = undefined;
      }
      if (!batch || typeof batch !== 'object' || !Array.isArray(batchOps)) {
        throw new TypeError(`applyCompiledBatches: invalid batch at index ${i}`);
      }
      let region;
      let viewKey;
      let poolByteOffset;
      let writeCountRaw;
      try {
        region = batch.region;
        poolByteOffset = batch.poolByteOffset;
        writeCountRaw = batch.writeCount;
        viewKey = batch.viewKey || region;
      } catch {
        throw new TypeError(`applyCompiledBatches: invalid batch at index ${i}`);
      }
      if (!FIELD_TYPES.includes(region)) {
        throw new Error(`applyCompiledBatches: invalid batch region '${describeValue(region)}'`);
      }
      const target = buildRegionTarget(record.views, viewKey, poolByteOffset);
      const validationViews = {
        f32: record.views.f32.slice(),
        u32: record.views.u32.slice(),
        i32: record.views.i32.slice(),
        u16: record.views.u16.slice(),
        u8: record.views.u8.slice(),
      };
      const validationTarget = buildRegionTarget(validationViews, viewKey, poolByteOffset);
      const validationScratch = [];
      applySlotOps(validationTarget, batchOps, validationScratch);
      // viewKey/poolByteOffset agreement is judged after the validation
      // apply exactly as before, so a batch that fails both checks reports
      // the established validation error first. The snapshot values are
      // reused here so a flip-flop accessor cannot remap them.
      if (viewKey !== region) {
        throw new Error(`applyCompiledBatches: batch viewKey '${describeValue(viewKey)}' does not match region '${describeValue(region)}'`);
      }
      const regionBase = template.regions[region].base;
      if (poolByteOffset !== regionBase) {
        throw new RangeError(`applyCompiledBatches: batch poolByteOffset ${describeValue(poolByteOffset)} does not match '${describeValue(region)}' region base ${regionBase}`);
      }
      prepared.push({ batchSeqOps: batchOps, target, viewKey });
      writes += writeCountRaw === undefined ? batchOps.length : writeCountRaw;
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
        applySlotOps(item.target, item.batchSeqOps, record.scratchDirty);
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
  // Snapshot the handle's store exactly once and bind its _requireRecord:
  // a throwing accessor, a revoked Proxy, or a flip-flop getter must surface
  // as the contract TypeError, never the host error, and must not remap
  // between the capability check and the call. Mock stores used by
  // contract tests (a plain object whose _requireRecord closes over its
  // own handle) keep working unchanged.
  let store;
  let requireRecord;
  try {
    if (!handle || typeof handle !== 'object') throw invalidHandleError();
    store = handle.store;
  } catch {
    throw new TypeError('resolveHandleRecord: expected an instance handle created by InstanceStore');
  }
  try {
    requireRecord = store && typeof store === 'object' ? store._requireRecord : null;
  } catch {
    requireRecord = null;
  }
  if (!store || typeof requireRecord !== 'function') {
    throw new TypeError('resolveHandleRecord: expected an instance handle created by InstanceStore');
  }
  return requireRecord.call(store, handle);
}

export function createInstanceStore(registry) {
  return new InstanceStore(registry);
}

// Snapshot a store capability exactly once and bind it: a throwing
// accessor on the store object must surface as the established
// `${name}: store is required` TypeError, never the host error, and must
// not remap between the check and the call.
function readStoreMethod(store, methodName, fnName) {
  let method;
  try {
    method = store && typeof store === 'object' ? store[methodName] : null;
  } catch {
    method = null;
  }
  if (typeof method !== 'function') {
    throw new TypeError(`${fnName}: store is required`);
  }
  return method;
}

export function mountInstance(store, templateId, initialSlotValues) {
  const method = readStoreMethod(store, 'mountInstance', 'mountInstance');
  return method.call(store, templateId, initialSlotValues);
}

export function unmountInstance(store, handle) {
  const method = readStoreMethod(store, 'unmountInstance', 'unmountInstance');
  return method.call(store, handle);
}

export function getInstanceView(store, handle) {
  const method = readStoreMethod(store, 'getInstanceView', 'getInstanceView');
  return method.call(store, handle);
}

export { FIELD_SIZES };
