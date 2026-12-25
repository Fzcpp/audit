import {
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
} from '../ir/slots.mjs';

export const FIELD_TYPES = Object.freeze(['f32', 'u32', 'i32', 'u16', 'u8']);
const FIELD_TYPE_SET = new Set(FIELD_TYPES);
export const FIELD_SIZES = Object.freeze({ f32: 4, u32: 4, i32: 4, u16: 2, u8: 1 });
export const FIELD_ALIGN = Object.freeze({ f32: 4, u32: 4, i32: 4, u16: 2, u8: 1 });
export const REGION_ORDER = FIELD_TYPES;
export const SLOT_TYPES = Object.freeze(['text', 'image', 'progress', 'state', 'visibility']);
const SLOT_TYPE_SET = new Set(SLOT_TYPES);
export const MAX_BLOCK_BYTES = 65536;

const SLOT_EXPECTED_FIELD_TYPE = Object.freeze({
  text: 'f32',
  image: 'u32',
  progress: 'f32',
  state: 'u32',
  visibility: 'u16',
});

const CONVENTIONAL_FIELDS = Object.freeze([
  Object.freeze({ name: 'rect.x0', type: 'f32', default: 0 }),
  Object.freeze({ name: 'rect.y0', type: 'f32', default: 0 }),
  Object.freeze({ name: 'rect.x1', type: 'f32', default: 0 }),
  Object.freeze({ name: 'rect.y1', type: 'f32', default: 0 }),
  Object.freeze({ name: 'content', type: 'u32', default: 0 }),
  Object.freeze({ name: 'visibleFlag', type: 'u16', default: 1 }),
]);

const VALUE_TYPE_NUM_TO_NAME = Object.freeze({
  [PATCH_VALUE_TYPES.F32]: 'f32',
  [PATCH_VALUE_TYPES.U32]: 'u32',
  [PATCH_VALUE_TYPES.I32]: 'i32',
  [PATCH_VALUE_TYPES.U16]: 'u16',
  [PATCH_VALUE_TYPES.U8]: 'u8',
  [PATCH_VALUE_TYPES.I16]: 'i16',
});

const VALUE_TYPE_STR_TO_NAME = Object.freeze({
  f32: 'f32',
  float32: 'f32',
  u32: 'u32',
  uint32: 'u32',
  i32: 'i32',
  int32: 'i32',
  u16: 'u16',
  uint16: 'u16',
  i16: 'i16',
  int16: 'i16',
  u8: 'u8',
  uint8: 'u8',
  byte: 'u8',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function align4(value) {
  return Math.ceil(value / 4) * 4;
}

export function normalizePatchValueTypeName(valueType, label = 'valueType') {
  if (typeof valueType === 'number') {
    const name = VALUE_TYPE_NUM_TO_NAME[valueType];
    if (!name) throw new Error(`${label}: unsupported patch valueType ${valueType}`);
    return name;
  }
  if (typeof valueType === 'string') {
    const name = VALUE_TYPE_STR_TO_NAME[valueType.toLowerCase()];
    if (!name) throw new Error(`${label}: unsupported patch valueType '${valueType}'`);
    return name;
  }
  throw new TypeError(`${label}: patch valueType must be a number or string, got ${typeof valueType}`);
}

export function validateFieldValue(fieldOrType, value, label = 'value') {
  const type = typeof fieldOrType === 'string' ? fieldOrType : fieldOrType.type;
  const name = typeof fieldOrType === 'string' ? label : `${label} ('${fieldOrType.name}')`;
  if (type === 'f32') {
    if (typeof value !== 'number') throw new TypeError(`${name}: expected f32 number, got ${typeof value}`);
    if (Number.isNaN(value)) throw new RangeError(`${name}: f32 value must not be NaN`);
    if (!Number.isFinite(value)) throw new RangeError(`${name}: f32 value must be finite, got ${value}`);
    const rounded = Math.fround(value);
    if (!Number.isFinite(rounded)) throw new RangeError(`${name}: f32 value overflows float32 (${value})`);
    return rounded;
  }
  if (type === 'u32') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`${name}: expected u32 integer in [0, 4294967295], got ${value}`);
    }
    return value === 0 ? 0 : value;
  }
  if (type === 'i32') {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
      throw new RangeError(`${name}: expected i32 integer in [-2147483648, 2147483647], got ${value}`);
    }
    return value === 0 ? 0 : value;
  }
  if (type === 'u16') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new RangeError(`${name}: expected u16 integer in [0, 65535], got ${value}`);
    }
    return value === 0 ? 0 : value;
  }
  if (type === 'u8') {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new RangeError(`${name}: expected u8 integer in [0, 255], got ${value}`);
    }
    return value === 0 ? 0 : value;
  }
  throw new Error(`${name}: unsupported field type '${type}'`);
}

export function resolveOpcodeCode(op, label = 'slot op') {
  let code;
  if (Array.isArray(op)) code = op[0];
  else if (op && typeof op === 'object') code = op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type);
  else throw new TypeError(`${label}: op must be an array or object`);
  if (code === SET_F32 || code === SET_U32 || code === SET_I32 || code === APPLY_STATE_PATCH || code === SET_VISIBLE) {
    return code;
  }
  throw new Error(`${label}: unknown slot opcode ${String(code)}`);
}

export function resolveByteOffsetOperand(op, elementBytes, label = 'slot op') {
  let byteOffset;
  if (Array.isArray(op)) {
    byteOffset = op[1];
  } else if (op && typeof op === 'object') {
    if (op.byteOffset !== undefined) byteOffset = op.byteOffset;
    else if (op.offset !== undefined) byteOffset = op.offset;
    else if (op.index !== undefined) byteOffset = op.index * elementBytes;
    else if (op.fieldIndex !== undefined) byteOffset = op.fieldIndex * elementBytes;
    else throw new RangeError(`${label}: op requires byteOffset, offset or index`);
  } else {
    throw new TypeError(`${label}: op must be an array or object`);
  }
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`${label}: byteOffset must be a non-negative integer, got ${byteOffset}`);
  }
  if (byteOffset % elementBytes !== 0) {
    throw new RangeError(`${label}: byteOffset ${byteOffset} is not ${elementBytes}-byte aligned`);
  }
  return byteOffset;
}

export function resolveVisibilityOperand(op, label = 'SET_VISIBLE') {
  let rawOffset;
  if (Array.isArray(op)) {
    rawOffset = op[1];
  } else if (op && typeof op === 'object') {
    if (op.byteOffset !== undefined) rawOffset = op.byteOffset;
    else if (op.offset !== undefined) rawOffset = op.offset;
    else if (op.index !== undefined) rawOffset = op.index * 2;
    else throw new RangeError(`${label}: op requires byteOffset, offset or index`);
  } else {
    throw new TypeError(`${label}: op must be an array or object`);
  }
  if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset % 2 !== 0) {
    throw new RangeError(`${label}: byteOffset must be a non-negative 2-byte aligned integer, got ${rawOffset}`);
  }
  let rawValue;
  if (Array.isArray(op)) {
    if (op.length < 3) {
      throw new RangeError(`${label}: array form requires all three elements [SET_VISIBLE, byteOffset, value]`);
    }
    rawValue = op[2];
  } else if (op && typeof op === 'object') {
    if ('value' in op) rawValue = op.value;
    else if ('visible' in op) rawValue = op.visible;
    else throw new RangeError(`${label}: op requires value or visible`);
  } else {
    throw new TypeError(`${label}: op must be an array or object`);
  }
  let value;
  if (typeof rawValue === 'boolean') value = rawValue ? 1 : 0;
  else if (rawValue === 0 || rawValue === 1) value = rawValue;
  else throw new RangeError(`${label}: visibility value must be boolean or 0/1, got ${String(rawValue)}`);
  return { byteOffset: rawOffset, value };
}

export function parsePatchEntry(entry, basePoolOffset = 0, label = 'patch entry') {
  if (!Number.isInteger(basePoolOffset) || basePoolOffset < 0) {
    throw new RangeError(`${label}: basePoolOffset must be a non-negative integer, got ${basePoolOffset}`);
  }
  let offset;
  let valueType;
  let value;
  if (Array.isArray(entry)) {
    if (entry.length < 3) {
      throw new RangeError(`${label}: entry tuple requires [slotByteOffsetInPool, valueType, value]`);
    }
    offset = entry[0];
    valueType = entry[1];
    value = entry[2];
  } else if (isPlainObject(entry)) {
    if (entry.slotByteOffsetInPool !== undefined) offset = entry.slotByteOffsetInPool;
    else if (entry.byteOffsetInPool !== undefined) offset = entry.byteOffsetInPool;
    else if (entry.byteOffset !== undefined) offset = entry.byteOffset;
    else if (entry.offset !== undefined) offset = entry.offset;
    else throw new RangeError(`${label}: entry object requires slotByteOffsetInPool, byteOffsetInPool, byteOffset or offset`);
    if (entry.valueType !== undefined) valueType = entry.valueType;
    else if (entry.type !== undefined) valueType = entry.type;
    else if (entry.kind !== undefined) valueType = entry.kind;
    else throw new RangeError(`${label}: entry object requires valueType, type or kind`);
    value = entry.value;
  } else {
    throw new TypeError(`${label}: patch entry must be an array or object`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(`${label}: entry offset must be a non-negative integer, got ${offset}`);
  }
  const blockOffset = basePoolOffset + offset;
  if (!Number.isInteger(blockOffset) || blockOffset < 0) {
    throw new RangeError(`${label}: entry block offset out of range (${offset} + ${basePoolOffset})`);
  }
  return {
    blockOffset,
    valueTypeName: normalizePatchValueTypeName(valueType, label),
    value,
  };
}

export function extractApplyStatePatchOperand(op, label = 'APPLY_STATE_PATCH') {
  let table;
  let basePoolOffset = 0;
  if (Array.isArray(op)) {
    if (op[1] != null && typeof op[1] !== 'string' && typeof op[1][Symbol.iterator] === 'function') {
      table = op[1];
    } else {
      basePoolOffset = op[1] === undefined ? 0 : op[1];
      table = op[2];
    }
  } else if (op && typeof op === 'object') {
    if (op.patches !== undefined) table = op.patches;
    else if (op.patchTable !== undefined) table = op.patchTable;
    else if (op.table !== undefined) table = op.table;
    else if (op.patch !== undefined) table = op.patch;
    if (op.instanceByteOffset !== undefined) basePoolOffset = op.instanceByteOffset;
    else if (op.baseByteOffset !== undefined) basePoolOffset = op.baseByteOffset;
    else if (op.byteOffsetInPool !== undefined) basePoolOffset = op.byteOffsetInPool;
    else if (op.offset !== undefined) basePoolOffset = op.offset;
  } else {
    throw new TypeError(`${label}: op must be an array or object`);
  }
  if (!Number.isInteger(basePoolOffset) || basePoolOffset < 0) {
    throw new RangeError(`${label}: basePoolOffset must be a non-negative integer, got ${basePoolOffset}`);
  }
  if (table == null || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') {
    throw new TypeError(`${label}: requires an iterable patch table`);
  }
  return { table, basePoolOffset };
}

// Cheap re-validation of an already-normalized batch without the scratch
// round-trip: entries have passed field lookup, valueType match and
// validateFieldValue, and blockOffset is a declared field start, so the only
// remaining checks applySlotOps would run are alignment/bounds/value range —
// all already guaranteed (error text/logic pinned by tests).
function validateCompiledBatch(list, region, poolByteOffset, label) {
  try {
    for (let i = 0; i < list.length; i += 1) {
      const e = list[i];
      const type = e.valueType;
      const viewByteOffset = e.blockOffset - poolByteOffset;
      if (region !== type) throw new Error(`region mismatch for ${type} entry in ${region} batch`);
      if (type === 'f32') {
        if (typeof e.value !== 'number' || Number.isNaN(e.value)) throw new TypeError(`applySlotOps: SET_F32 value must be a number, got ${e.value}`);
        if (viewByteOffset % 4 !== 0) throw new RangeError(`patch f32 offset ${viewByteOffset} is not 4-byte aligned`);
      } else if (type === 'u32') {
        if (!Number.isInteger(e.value) || e.value < 0 || e.value > 0xffffffff) throw new RangeError(`applySlotOps: SET_U32 value must be u32, got ${e.value}`);
        if (viewByteOffset % 4 !== 0) throw new RangeError(`patch u32 offset ${viewByteOffset} is not 4-byte aligned`);
      } else if (type === 'i32') {
        if (!Number.isInteger(e.value) || e.value < -0x80000000 || e.value > 0x7fffffff) throw new RangeError(`applySlotOps: SET_I32 value must be i32, got ${e.value}`);
        if (viewByteOffset % 4 !== 0) throw new RangeError(`patch i32 offset ${viewByteOffset} is not 4-byte aligned`);
      } else if (type === 'u16') {
        if (!Number.isInteger(e.value) || e.value < 0 || e.value > 0xffff) throw new RangeError(`applySlotOps: u16/i16 value out of range, got ${e.value}`);
        if (viewByteOffset % 2 !== 0) throw new RangeError(`applySlotOps: u16 byteOffset ${viewByteOffset} is not 2-byte aligned`);
      } else if (type === 'u8') {
        if (!Number.isInteger(e.value) || e.value < 0 || e.value > 0xff) throw new RangeError(`applySlotOps: u8 value out of range, got ${e.value}`);
      } else {
        throw new Error(`applySlotOps: unsupported patch valueType ${String(type)}`);
      }
    }
  } catch (err) {
    throw new RangeError(`${label}: compiled ${region} batch failed validation: ${err && err.message ? err.message : err}`);
  }
}

function validateStateFieldWrite(stateValue, label) {
  try {
    if (!Number.isInteger(stateValue) || stateValue < 0 || stateValue > 0xffffffff) {
      throw new RangeError(`applySlotOps: SET_U32 value must be u32, got ${stateValue}`);
    }
  } catch (err) {
    throw new RangeError(`${label}: state field write failed validation: ${err && err.message ? err.message : err}`);
  }
}

export function buildRegionTarget(views, region, poolByteOffset) {
  if (region === 'f32') return { f32: views.f32, poolByteOffset };
  if (region === 'u32') return { u32: views.u32, poolByteOffset };
  if (region === 'i32') return { i32: views.i32, poolByteOffset };
  if (region === 'u16') return { u16: views.u16, visible: views.u16, poolByteOffset, visiblePoolByteOffset: poolByteOffset };
  if (region === 'u8') return { u8: views.u8, poolByteOffset };
  throw new Error(`buildRegionTarget: unsupported region '${region}'`);
}

function compileStatePatch(patchInput, stateId, ctx, label) {
  const rawEntries = [];

  const addParsedEntry = (entry, basePoolOffset, entryLabel) => {
    rawEntries.push(parsePatchEntry(entry, basePoolOffset, entryLabel));
  };

  const addTable = (table, basePoolOffset, tableLabel) => {
    if (table == null || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') {
      throw new TypeError(`${tableLabel}: patch table must be iterable`);
    }
    let index = 0;
    for (const entry of table) {
      addParsedEntry(entry, basePoolOffset, `${tableLabel}[${index}]`);
      index += 1;
    }
  };

  const addOps = (ops, opsLabel) => {
    if (ops == null || typeof ops === 'string' || typeof ops[Symbol.iterator] !== 'function') {
      throw new TypeError(`${opsLabel}: ops must be iterable`);
    }
    let index = 0;
    for (const op of ops) {
      const opLabel = `${opsLabel}[${index}]`;
      const code = resolveOpcodeCode(op, opLabel);
      if (code === SET_F32) {
        const offset = resolveByteOffsetOperand(op, 4, opLabel);
        const value = Array.isArray(op) ? op[2] : op.value;
        rawEntries.push({ blockOffset: ctx.regions.f32.base + offset, valueTypeName: 'f32', value });
      } else if (code === SET_U32) {
        const offset = resolveByteOffsetOperand(op, 4, opLabel);
        const value = Array.isArray(op) ? op[2] : op.value;
        rawEntries.push({ blockOffset: ctx.regions.u32.base + offset, valueTypeName: 'u32', value });
      } else if (code === SET_I32) {
        const offset = resolveByteOffsetOperand(op, 4, opLabel);
        const value = Array.isArray(op) ? op[2] : op.value;
        rawEntries.push({ blockOffset: ctx.regions.i32.base + offset, valueTypeName: 'i32', value });
      } else if (code === SET_VISIBLE) {
        const { byteOffset, value } = resolveVisibilityOperand(op, opLabel);
        const blockOffset = ctx.regions.u16.base + byteOffset;
        const targetField = ctx.fieldByBlockOffset.get(blockOffset);
        if (targetField && targetField.type === 'u16' && targetField.name !== 'visibleFlag') {
          throw new Error(`${opLabel}: SET_VISIBLE must target 'visibleFlag', got '${targetField.name}'`);
        }
        rawEntries.push({ blockOffset, valueTypeName: 'u16', value });
      } else if (code === APPLY_STATE_PATCH) {
        const { table, basePoolOffset } = extractApplyStatePatchOperand(op, opLabel);
        addTable(table, basePoolOffset, `${opLabel}.table`);
      }
      index += 1;
    }
  };

  if (patchInput != null) {
    if (Array.isArray(patchInput)) {
      addTable(patchInput, 0, `${label}.table`);
    } else if (isPlainObject(patchInput)) {
      if (patchInput.ops !== undefined || patchInput.slotOps !== undefined) {
        addOps(patchInput.ops !== undefined ? patchInput.ops : patchInput.slotOps, `${label}.ops`);
      } else if (patchInput.entries !== undefined || patchInput.table !== undefined || patchInput.patches !== undefined) {
        const table = patchInput.entries !== undefined
          ? patchInput.entries
          : (patchInput.table !== undefined ? patchInput.table : patchInput.patches);
        addTable(table, 0, `${label}.table`);
      } else if (patchInput.slotByteOffsetInPool !== undefined || patchInput.byteOffsetInPool !== undefined
        || patchInput.byteOffset !== undefined || patchInput.offset !== undefined) {
        addParsedEntry(patchInput, 0, label);
      } else {
        throw new TypeError(`${label}: state patch object requires ops, slotOps, table, entries or patches`);
      }
    } else {
      throw new TypeError(`${label}: state patch must be an array or object`);
    }
  }

  const groups = new Map();
  const normalizedEntries = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const raw = rawEntries[i];
    const entryLabel = `${label}.entry[${i}]`;
    if (!Number.isInteger(raw.blockOffset) || raw.blockOffset < 0 || raw.blockOffset >= ctx.blockBytes) {
      throw new RangeError(`${entryLabel}: blockOffset ${raw.blockOffset} is outside instance block [0, ${ctx.blockBytes})`);
    }
    const field = ctx.fieldByBlockOffset.get(raw.blockOffset);
    if (!field) {
      throw new RangeError(`${entryLabel}: no declared field at blockOffset ${raw.blockOffset}`);
    }
    if (raw.valueTypeName !== field.type) {
      throw new RangeError(`${entryLabel}: valueType '${raw.valueTypeName}' does not match field '${field.name}' of type '${field.type}'`);
    }
    const normalizedValue = validateFieldValue(field, raw.value, entryLabel);
    const entry = Object.freeze({
      blockOffset: field.blockOffset,
      valueType: field.type,
      value: normalizedValue,
    });
    normalizedEntries.push(entry);
    let list = groups.get(field.type);
    if (!list) {
      list = [];
      groups.set(field.type, list);
    }
    list.push(entry);
  }

  const batches = [];
  for (const region of REGION_ORDER) {
    const list = groups.get(region);
    if (!list || list.length === 0) continue;
    const table = Object.freeze(list.map((e) => Object.freeze([e.blockOffset, e.valueType, e.value])));
    const ops = Object.freeze([Object.freeze([APPLY_STATE_PATCH, table])]);
    const poolByteOffset = ctx.regions[region].base;
    const batch = Object.freeze({
      region,
      viewKey: region,
      poolByteOffset,
      ops,
      writeCount: list.length,
    });
    validateCompiledBatch(list, region, poolByteOffset, label);
    batches.push(batch);
  }

  if (ctx.stateField) {
    const stateField = ctx.stateField;
    const stateValue = validateFieldValue(stateField, stateId, `${label} stateId`);
    const ops = Object.freeze([Object.freeze([SET_U32, stateField.offset, stateValue])]);
    const poolByteOffset = ctx.regions.u32.base;
    const batch = Object.freeze({
      region: 'u32',
      viewKey: 'u32',
      poolByteOffset,
      ops,
      writeCount: 1,
    });
    validateStateFieldWrite(stateValue, label);
    batches.push(batch);
  }

  return Object.freeze({
    entries: Object.freeze(normalizedEntries),
    batches: Object.freeze(batches),
  });
}

function normalizeFields(rawFields, templateId, allocateDefaults = true) {
  if (rawFields !== undefined && !Array.isArray(rawFields)) {
    throw new TypeError(`template '${templateId}': fields must be an array`);
  }
  const inputFields = rawFields === undefined ? [] : rawFields;
  const declared = new Map();
  for (let i = 0; i < inputFields.length; i += 1) {
    const raw = inputFields[i];
    if (!isPlainObject(raw)) throw new TypeError(`template '${templateId}' field[${i}]: expected object`);
    if (typeof raw.name !== 'string' || raw.name.length === 0) {
      throw new TypeError(`template '${templateId}' field[${i}]: name must be a non-empty string`);
    }
    if (declared.has(raw.name)) {
      throw new Error(`template '${templateId}': duplicate field name '${raw.name}'`);
    }
    if (!FIELD_TYPE_SET.has(raw.type)) {
      throw new Error(`template '${templateId}' field '${raw.name}': unsupported type '${String(raw.type)}'`);
    }
    if (!Object.prototype.hasOwnProperty.call(raw, 'default') || raw.default === undefined) {
      throw new TypeError(`template '${templateId}' field '${raw.name}': missing default value`);
    }
    const normalizedDefault = validateFieldValue(raw.type, raw.default, `template '${templateId}' field '${raw.name}' default`);
    let explicitOffset;
    const hasByteOffset = raw.byteOffset !== undefined;
    const hasOffset = raw.offset !== undefined;
    if (hasByteOffset || hasOffset) {
      if (hasByteOffset && hasOffset && raw.byteOffset !== raw.offset) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byteOffset and offset disagree`);
      }
      explicitOffset = hasByteOffset ? raw.byteOffset : raw.offset;
      if (!Number.isInteger(explicitOffset) || explicitOffset < 0) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset must be a non-negative integer, got ${explicitOffset}`);
      }
      const align = FIELD_ALIGN[raw.type];
      if (explicitOffset % align !== 0) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset ${explicitOffset} is not ${align}-byte aligned for ${raw.type}`);
      }
      if (explicitOffset + FIELD_SIZES[raw.type] > MAX_BLOCK_BYTES) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset ${explicitOffset} exceeds max block bytes ${MAX_BLOCK_BYTES}`);
      }
    }
    declared.set(raw.name, {
      name: raw.name,
      type: raw.type,
      default: normalizedDefault,
      explicitOffset,
      offset: undefined,
    });
  }

  const ordered = [];
  for (const raw of inputFields) ordered.push(declared.get(raw.name));

  for (const conv of CONVENTIONAL_FIELDS) {
    const existing = declared.get(conv.name);
    if (existing) {
      if (existing.type !== conv.type) {
        throw new TypeError(`template '${templateId}' field '${conv.name}': conventional field must have type '${conv.type}', got '${existing.type}'`);
      }
    } else {
      const injected = { name: conv.name, type: conv.type, default: conv.default, explicitOffset: undefined, offset: undefined };
      declared.set(conv.name, injected);
      ordered.push(injected);
    }
  }

  const occupiedByType = {};
  const nextFreeByType = {};
  for (const t of FIELD_TYPES) { occupiedByType[t] = []; nextFreeByType[t] = 0; }

  // Pass 1: reject overlapping explicit offsets in declaration order (the
  // pre-M321 scan also ran this before any allocation). Each type's interval
  // list is kept sorted by start so both checks below can binary-search.
  for (const field of ordered) {
    if (field.explicitOffset === undefined) continue;
    const size = FIELD_SIZES[field.type];
    const list = occupiedByType[field.type];
    const start = field.explicitOffset;
    const end = start + size;
    const at = firstIntervalAfter(list, start);
    const hit = list[at];
    if (hit && start < hit[1] && end > hit[0]) {
      throw new RangeError(`template '${templateId}' field '${field.name}': explicit offset ${start} overlaps another ${field.type} field`);
    }
    list.splice(at, 0, [start, end]);
  }

  // Pass 2: declaration-order placement. nextFreeByType advances at each
  // field's declaration position exactly like the pre-M321 scan, so an auto
  // field declared before a same-type explicit field is placed from the lower
  // watermark and only skips intervals it actually overlaps.
  for (const field of ordered) {
    const size = FIELD_SIZES[field.type];
    let offset;
    if (field.explicitOffset !== undefined) {
      offset = field.explicitOffset;
    } else {
      const align = FIELD_ALIGN[field.type];
      const list = occupiedByType[field.type];
      let candidate = Math.ceil(nextFreeByType[field.type] / align) * align;
      let insertAt = firstIntervalAfter(list, candidate);
      while (insertAt < list.length && candidate + size > list[insertAt][0]) {
        candidate = Math.ceil(list[insertAt][1] / align) * align;
        insertAt = firstIntervalAfter(list, candidate);
      }
      offset = candidate;
      list.splice(insertAt, 0, [offset, offset + size]);
    }
    field.offset = offset;
    const end = offset + size;
    if (end > nextFreeByType[field.type]) nextFreeByType[field.type] = end;
    if (end > MAX_BLOCK_BYTES) {
      throw new RangeError(`template '${templateId}' field '${field.name}': layout exceeds max block bytes ${MAX_BLOCK_BYTES}`);
    }
  }

  const regions = {};
  let cursor = 0;
  for (const type of REGION_ORDER) {
    const base = align4(cursor);
    const bytes = nextFreeByType[type];
    const size = FIELD_SIZES[type];
    if (bytes % size !== 0) throw new RangeError(`template '${templateId}': ${type} region bytes ${bytes} not multiple of ${size}`);
    regions[type] = { base, bytes, count: bytes / size, size };
    cursor = base + bytes;
  }
  const blockBytes = align4(cursor);
  if (blockBytes > MAX_BLOCK_BYTES) {
    throw new RangeError(`template '${templateId}': block size ${blockBytes} exceeds max block bytes ${MAX_BLOCK_BYTES}`);
  }

  const fields = [];
  const fieldMap = new Map();
  const fieldByRegionOffset = new Map();
  const fieldByBlockOffset = new Map();
  const defaults = allocateDefaults ? emptyViews(regions) : null;
  for (const raw of ordered) {
    const size = FIELD_SIZES[raw.type];
    const align = FIELD_ALIGN[raw.type];
    const regionBase = regions[raw.type].base;
    const field = Object.freeze({
      name: raw.name,
      type: raw.type,
      default: raw.default,
      size,
      align,
      offset: raw.offset,
      byteOffset: raw.offset,
      blockOffset: regionBase + raw.offset,
      index: raw.offset / size,
      region: raw.type,
      regionBase,
    });
    if (field.index !== Math.floor(field.index)) {
      throw new RangeError(`template '${templateId}' field '${field.name}': offset ${raw.offset} not aligned to element size ${size}`);
    }
    fields.push(field);
    fieldMap.set(field.name, field);
    fieldByRegionOffset.set(`${field.type}:${field.offset}`, field);
    fieldByBlockOffset.set(field.blockOffset, field);
    if (defaults !== null) defaults[field.type][field.index] = field.default;
  }

  return { fields, fieldMap, fieldByRegionOffset, fieldByBlockOffset, regions, blockBytes, defaults };
}

// First interval with end > offset, in a per-type list kept sorted by start
// (starts are distinct and ascending, maintained by the sorted insertions in
// normalizeFields).
function firstIntervalAfter(list, offset) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] > offset) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// Layout-only entry used by mountIR state-slot patches: computes field
// blockOffsets (the only thing pass1 consumers read) without building the
// default views, slot metadata or compiled batches. On the returned object
// `defaults` is always null; only fields/fieldMap/fieldBy*/regions/blockBytes
// are meant for consumption. normalizeFields keeps the thrown error contract
// identical because it is reused as-is.
export function computeFieldLayout(fields, templateId) {
  return normalizeFields(fields, templateId, false);
}

function emptyViews(regions) {
  return {
    f32: new Float32Array(regions.f32.count),
    u32: new Uint32Array(regions.u32.count),
    i32: new Int32Array(regions.i32.count),
    u16: new Uint16Array(regions.u16.count),
    u8: new Uint8Array(regions.u8.count),
  };
}

function resolveSlotField(rawSlot, slotName, templateId, expectedType, normalized) {
  const { fieldMap, fields } = normalized;
  const hasName = rawSlot.fieldName !== undefined;
  const hasOffset = rawSlot.fieldOffset !== undefined;
  let field = null;

  if (hasName) {
    if (typeof rawSlot.fieldName !== 'string' || rawSlot.fieldName.length === 0) {
      throw new TypeError(`template '${templateId}' slot '${slotName}': fieldName must be a non-empty string`);
    }
    field = fieldMap.get(rawSlot.fieldName);
    if (!field) {
      throw new Error(`template '${templateId}' slot '${slotName}': unknown fieldName '${rawSlot.fieldName}'`);
    }
    if (field.type !== expectedType) {
      throw new TypeError(`template '${templateId}' slot '${slotName}': field '${field.name}' has type '${field.type}', expected '${expectedType}'`);
    }
  }

  if (hasOffset) {
    const offset = rawSlot.fieldOffset;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`template '${templateId}' slot '${slotName}': fieldOffset must be a non-negative integer, got ${offset}`);
    }
    const align = FIELD_ALIGN[expectedType];
    if (offset % align !== 0) {
      throw new RangeError(`template '${templateId}' slot '${slotName}': fieldOffset ${offset} is not ${align}-byte aligned for '${expectedType}'`);
    }
    if (offset >= normalized.regions[expectedType].bytes) {
      throw new RangeError(`template '${templateId}' slot '${slotName}': fieldOffset ${offset} out of bounds for '${expectedType}' region (${normalized.regions[expectedType].bytes} bytes)`);
    }
    if (field) {
      if (field.offset !== offset) {
        throw new RangeError(`template '${templateId}' slot '${slotName}': fieldOffset ${offset} disagrees with field '${field.name}' offset ${field.offset}`);
      }
    } else {
      const byOffset = normalized.fieldByRegionOffset.get(`${expectedType}:${offset}`);
      if (!byOffset) {
        throw new RangeError(`template '${templateId}' slot '${slotName}': no declared '${expectedType}' field at offset ${offset}`);
      }
      field = byOffset;
    }
  }

  if (!field && expectedType === 'u16') {
    const visibleField = fieldMap.get('visibleFlag');
    if (visibleField && visibleField.type === 'u16') field = visibleField;
  }
  if (!field) {
    throw new Error(`template '${templateId}' slot '${slotName}': requires fieldName or fieldOffset referencing a '${expectedType}' field`);
  }
  if (rawSlot.fieldName !== undefined && field.name !== rawSlot.fieldName) {
    throw new RangeError(`template '${templateId}' slot '${slotName}': resolved field '${field.name}' disagrees with fieldName '${rawSlot.fieldName}'`);
  }
  return field;
}

export function normalizeTemplateDescriptor(descriptor) {
  if (!isPlainObject(descriptor)) {
    throw new TypeError('normalizeTemplateDescriptor: descriptor must be an object');
  }
  const { templateId } = descriptor;
  if (typeof templateId !== 'string' || templateId.length === 0) {
    throw new TypeError('template descriptor: templateId must be a non-empty string');
  }
  const { componentShapeKey } = descriptor;
  if (typeof componentShapeKey !== 'string' || componentShapeKey.length === 0) {
    throw new TypeError(`template '${templateId}': componentShapeKey must be a non-empty string`);
  }
  const { skeletonElementCount } = descriptor;
  if (!Number.isInteger(skeletonElementCount) || skeletonElementCount < 0) {
    throw new RangeError(`template '${templateId}': skeletonElementCount must be a non-negative integer, got ${skeletonElementCount}`);
  }
  if (!Array.isArray(descriptor.slots)) {
    throw new TypeError(`template '${templateId}': slots must be an array`);
  }

  const normalized = normalizeFields(descriptor.fields, templateId);
  const defaults = normalized.defaults;

  const fieldMap = normalized.fieldMap;
  const visibleFlagField = fieldMap.get('visibleFlag');
  const slots = [];
  const slotMap = new Map();

  for (let i = 0; i < descriptor.slots.length; i += 1) {
    const rawSlot = descriptor.slots[i];
    if (!isPlainObject(rawSlot)) {
      throw new TypeError(`template '${templateId}' slots[${i}]: expected object`);
    }
    const slotName = rawSlot.name;
    if (typeof slotName !== 'string' || slotName.length === 0) {
      throw new TypeError(`template '${templateId}' slots[${i}]: name must be a non-empty string`);
    }
    if (slotMap.has(slotName)) {
      throw new Error(`template '${templateId}': duplicate slot name '${slotName}'`);
    }
    if (!SLOT_TYPE_SET.has(rawSlot.type)) {
      throw new Error(`template '${templateId}' slot '${slotName}': unsupported slot type '${String(rawSlot.type)}'`);
    }
    let intrinsicWidthIsolation = false;
    if (rawSlot.intrinsicWidthIsolation !== undefined) {
      if (typeof rawSlot.intrinsicWidthIsolation !== 'boolean') {
        throw new TypeError(`template '${templateId}' slot '${slotName}': intrinsicWidthIsolation must be boolean`);
      }
      intrinsicWidthIsolation = rawSlot.intrinsicWidthIsolation;
    }
    if (rawSlot.type !== 'text' && intrinsicWidthIsolation) {
      throw new Error(`template '${templateId}' slot '${slotName}': intrinsicWidthIsolation is only valid on text slots`);
    }

    const expectedType = SLOT_EXPECTED_FIELD_TYPE[rawSlot.type];
    let field = null;
    if (rawSlot.type === 'image' && rawSlot.fieldName === undefined && rawSlot.fieldOffset === undefined) {
      field = null;
    } else {
      field = resolveSlotField(rawSlot, slotName, templateId, expectedType, normalized);
      if (rawSlot.type === 'visibility' && field.name !== 'visibleFlag') {
        throw new Error(`template '${templateId}' slot '${slotName}': visibility slot must reference conventional field 'visibleFlag'`);
      }
    }

    const normalizedSlot = {
      index: i,
      name: slotName,
      type: rawSlot.type,
      fieldName: field ? field.name : null,
      fieldType: field ? field.type : null,
      fieldOffset: field ? field.offset : null,
      fieldIndex: field ? field.index : null,
      blockOffset: field ? field.blockOffset : null,
      intrinsicWidthIsolation,
      stateCount: 0,
      statePatch: null,
    };

    if (rawSlot.type === 'text') {
      const contentFieldName = rawSlot.contentFieldName !== undefined ? rawSlot.contentFieldName : 'content';
      if (typeof contentFieldName !== 'string' || contentFieldName.length === 0) {
        throw new TypeError(`template '${templateId}' slot '${slotName}': contentFieldName must be a non-empty string`);
      }
      const contentField = fieldMap.get(contentFieldName);
      if (!contentField) {
        throw new Error(`template '${templateId}' slot '${slotName}': unknown contentFieldName '${contentFieldName}'`);
      }
      if (contentField.type !== 'u32') {
        throw new TypeError(`template '${templateId}' slot '${slotName}': content field '${contentFieldName}' must be u32, got '${contentField.type}'`);
      }
      normalizedSlot.contentFieldName = contentField.name;
      normalizedSlot.contentFieldType = contentField.type;
      normalizedSlot.contentFieldOffset = contentField.offset;
      normalizedSlot.contentFieldIndex = contentField.index;
      normalizedSlot.contentBlockOffset = contentField.blockOffset;
    }

    if (rawSlot.type === 'state' && rawSlot.statePatch !== undefined && rawSlot.statePatch !== null) {
      const rawPatch = rawSlot.statePatch;
      if (!isPlainObject(rawPatch)) {
        throw new TypeError(`template '${templateId}' slot '${slotName}': statePatch must be an object`);
      }
      const stateCount = rawPatch.stateCount;
      if (!Number.isInteger(stateCount) || stateCount < 1) {
        throw new RangeError(`template '${templateId}' slot '${slotName}': statePatch.stateCount must be an integer >= 1, got ${stateCount}`);
      }
      if (!Array.isArray(rawPatch.patchesPerState)) {
        throw new TypeError(`template '${templateId}' slot '${slotName}': statePatch.patchesPerState must be an array`);
      }
      if (rawPatch.patchesPerState.length !== stateCount) {
        throw new RangeError(`template '${templateId}' slot '${slotName}': patchesPerState length ${rawPatch.patchesPerState.length} does not match stateCount ${stateCount}`);
      }
      const ctx = {
        fields: normalized.fields,
        fieldByBlockOffset: normalized.fieldByBlockOffset,
        regions: normalized.regions,
        blockBytes: normalized.blockBytes,
        stateField: field,
      };
      const patchesPerState = [];
      const compiledBatchesPerState = [];
      for (let stateId = 0; stateId < stateCount; stateId += 1) {
        const patchLabel = `template '${templateId}' slot '${slotName}' statePatch[${stateId}]`;
        const compiled = compileStatePatch(rawPatch.patchesPerState[stateId], stateId, ctx, patchLabel);
        patchesPerState.push(compiled.entries);
        compiledBatchesPerState.push(compiled.batches);
      }
      normalizedSlot.stateCount = stateCount;
      normalizedSlot.statePatch = Object.freeze({
        stateCount,
        patchesPerState: Object.freeze(patchesPerState),
        compiledBatchesPerState: Object.freeze(compiledBatchesPerState),
      });
    }

    const frozenSlot = Object.freeze(normalizedSlot);
    slots.push(frozenSlot);
    slotMap.set(slotName, frozenSlot);
  }

  const template = {
    templateId,
    componentShapeKey,
    skeletonElementCount,
    fields: Object.freeze(normalized.fields),
    fieldMap: normalized.fieldMap,
    fieldByRegionOffset: normalized.fieldByRegionOffset,
    fieldByBlockOffset: normalized.fieldByBlockOffset,
    slots: Object.freeze(slots),
    slotMap,
    regions: Object.freeze(normalized.regions),
    blockBytes: normalized.blockBytes,
    defaults: Object.freeze(defaults),
    visibleFlagField,
  };
  return Object.freeze(template);
}

export function createTemplateRegistry() {
  const templates = new Map();
  return {
    register(descriptor) {
      const template = normalizeTemplateDescriptor(descriptor);
      if (templates.has(template.templateId)) {
        throw new Error(`template registry: duplicate templateId '${template.templateId}'`);
      }
      templates.set(template.templateId, template);
      return template;
    },
    get(templateId) {
      if (typeof templateId !== 'string' || templateId.length === 0) {
        throw new TypeError('template registry: templateId must be a non-empty string');
      }
      const template = templates.get(templateId);
      if (!template) throw new Error(`template registry: unknown template '${templateId}'`);
      return template;
    },
    has(templateId) {
      return templates.has(templateId);
    },
    list() {
      return Array.from(templates.values());
    },
    clear() {
      templates.clear();
    },
    get size() {
      return templates.size;
    },
  };
}

const defaultRegistry = createTemplateRegistry();

export function registerTemplate(descriptor) {
  return defaultRegistry.register(descriptor);
}

export function getTemplate(templateId) {
  return defaultRegistry.get(templateId);
}

export function hasTemplate(templateId) {
  return defaultRegistry.has(templateId);
}

export function listTemplates() {
  return defaultRegistry.list();
}

export function clearTemplateRegistry() {
  defaultRegistry.clear();
}
