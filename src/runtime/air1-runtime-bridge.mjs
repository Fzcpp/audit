// Bridge between M27 AIR1 template loader (src/ir-loader) and M20 retained-mode instance runtime.
// M27/AIR1 coordinate convention (load-template.mjs, compile-templates.mjs):
//   - defaultBytes.{f32,u32,u16,u8} hold per-pool defaults sliced from SEC_STYLE_POOL_* (i32 defaults are appended after u32).
//   - slot.byteOffset / fieldByteOffsetInInstanceBlock is a byte offset inside the matching TypedArray pool
//     (targetType f32 -> f32 pool, u32 -> u32 pool, u16 -> u16 pool, u8 -> u8 pool).
//   - statePatch entry [slotByteOffsetInPool, valueType, value] uses the same per-pool origin (valueType I32 -> u32 pool,
//     I16 -> u16 pool; see load-template.mjs VALUE_TYPE_POOL_KEY).
// M20 coordinate convention (src/runtime/templates.mjs):
//   - fields[].byteOffset/offset are region-local (offset inside the typed array for that field type).
//   - regions[type].base packs regions in order [f32,u32,i32,u16,u8] aligned to 4 bytes, and field.blockOffset = region.base + field.offset.
//   - statePatch patchesPerState entries [offset, valueType, value] are interpreted by parsePatchEntry with basePoolOffset = 0,
//     so their offset must be M20 blockOffset (regions[type].base + poolLocalOffset), whereas direct SET_F32/SET_U32 ops use region-local offset.
// This bridge maps AIR1 per-pool byte offsets to exact M20 region-local field offsets and blockOffset-based patch entries,
// never fabricating AIR1 offsets and recording unmappable AIR1 slots explicitly in descriptor.unmappedSlots.

import { openTemplateDescriptors } from '../ir-loader/index.mjs';
import { validateAir1Bytes } from '../package-validator/validate-bundle.mjs';
import {
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
} from '../ir/slots.mjs';
import { normalizeTemplateDescriptor } from './templates.mjs';

export const AIR1_BRIDGE_VERSION = 'air1-m20-runtime-bridge-v1';
export const TEMPLATE_FLAG_SYNTHETIC_SLOTS = 0x01;

export const AIR1_SLOT_EXPECTED_TARGET = Object.freeze({
  text: 'f32',
  image: 'u32',
  progress: 'f32',
  state: 'u32',
  visibility: 'u16',
});

const KIND_NAMES = Object.freeze({ 1: 'text', 2: 'image', 3: 'progress', 4: 'state', 5: 'visibility' });
const VALUE_TYPE_CODES = Object.freeze({ f32: 1, float32: 1, u32: 2, uint32: 2, i32: 3, int32: 3, u16: 4, uint16: 4, u8: 5, uint8: 5, i16: 6, int16: 6 });
const POOL_FOR_VALUE_TYPE_CODE = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'u32', 4: 'u16', 5: 'u8', 6: 'u16' });
const FIELD_BYTES = Object.freeze({ f32: 4, u32: 4, u16: 2, u8: 1 });
const REGION_ORDER = Object.freeze(['f32', 'u32', 'i32', 'u16', 'u8']);
const CONVENTIONAL_F32 = Object.freeze(['rect.x0', 'rect.y0', 'rect.x1', 'rect.y1']);
const VALID_CONTENT_POLICIES = new Set(['slot-offset', 'dedicated', 'dedicated-extension', 'shared', 'shared-only', 'first-fit', 'none']);
const VALID_UNMAPPED_POLICIES = new Set(['record', 'omit', 'error']);
const VALID_STATE_BINDING_POLICIES = new Set(['first-slot', 'all', 'error']);
const VALID_STATE_INDEX_MODES = new Set(['auto', 'slot-index', 'state-id']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isDetachedBuffer(buffer) {
  try {
    const detached = buffer.detached;
    if (typeof detached === 'boolean') return detached;
    // ArrayBuffer.prototype.detached is absent on Node 20: fall back to the
    // spec probe — DataView throws only for detached ArrayBuffers.
    if (buffer instanceof ArrayBuffer || buffer instanceof SharedArrayBuffer) {
      try {
        new DataView(buffer);
        return false;
      } catch {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function describeValueType(value) {
  return typeof value;
}

function isBinaryInput(value) {
  try {
    return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
  } catch {
    return false;
  }
}

function toUint8Array(value, label) {
  let buffer;
  let byteOffset = 0;
  let byteLength;
  try {
    if (value instanceof Uint8Array) {
      buffer = value.buffer;
      if (isDetachedBuffer(buffer)) throw new TypeError(`${label}: detached ArrayBuffer`);
      return value;
    }
    if (value instanceof ArrayBuffer) {
      buffer = value;
    } else if (ArrayBuffer.isView(value)) {
      buffer = value.buffer;
      byteOffset = value.byteOffset;
      byteLength = value.byteLength;
    } else {
      throw new TypeError(`${label}: expected Uint8Array or ArrayBuffer`);
    }
  } catch (err) {
    if (err instanceof TypeError && (err.message.startsWith(label))) throw err;
    throw new TypeError(`${label}: detached ArrayBuffer`);
  }
  if (isDetachedBuffer(buffer)) {
    throw new TypeError(`${label}: detached ArrayBuffer`);
  }
  try {
    return byteLength === undefined
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer, byteOffset, byteLength);
  } catch {
    throw new TypeError(`${label}: detached ArrayBuffer`);
  }
}

function normalizeOptions(options, label) {
  if (options === undefined || options === null) return {};
  let plain = false;
  try {
    plain = isPlainObject(options);
  } catch {
    plain = false;
  }
  if (!plain) throw new TypeError(`${label}: options must be an object`);
  return options;
}

function assertOptionEnum(value, allowed, label) {
  if (!allowed.has(value)) {
    const shown = typeof value === 'string' ? value : describeValueType(value);
    throw new Error(`${label}: unsupported value '${shown}'`);
  }
  return value;
}

function align4(value) {
  return Math.ceil(value / 4) * 4;
}

export function isAir1TemplateDescriptor(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const defaultBytes = value.defaultBytes;
    if (!defaultBytes || typeof defaultBytes !== 'object') return false;
    return Array.isArray(value.slots);
  } catch {
    return false;
  }
}

function unwrapTemplateDescriptor(input) {
  if (isAir1TemplateDescriptor(input)) return input;
  try {
    if (input && typeof input === 'object' && isAir1TemplateDescriptor(input.descriptor)) return input.descriptor;
  } catch {
    return null;
  }
  try {
    if (input && typeof input === 'object' && isAir1TemplateDescriptor(input.decodedTemplate)) return input.decodedTemplate;
  } catch {
    return null;
  }
  return null;
}

function assertPlainObjectInput(value, label) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError(`${label}: expected a decoded AIR1 template descriptor object`);
    }
    return value;
  } catch (err) {
    if (err instanceof TypeError && err.message.startsWith(label)) throw err;
    throw new TypeError(`${label}: expected a decoded AIR1 template descriptor object`);
  }
}

function resolveNamespace(opts, desc) {
  let namespace;
  try {
    namespace = opts.namespace !== undefined ? opts.namespace : (desc.namespace !== undefined ? desc.namespace : 'air1');
  } catch {
    throw new TypeError('namespace must be a string');
  }
  if (typeof namespace !== 'string') throw new TypeError('namespace must be a string');
  return namespace;
}

function resolveTemplateIndex(opts, desc) {
  let templateIndex;
  try {
    templateIndex = Number.isInteger(desc.templateIndex) ? desc.templateIndex : (opts.templateIndex || 0);
  } catch {
    throw new TypeError('deriveAir1RuntimeTemplateId: expected a decoded AIR1 template descriptor object');
  }
  if (!Number.isInteger(templateIndex) || templateIndex < 0) {
    throw new RangeError(`deriveAir1RuntimeTemplateId: templateIndex must be a non-negative integer, got ${describeValueType(templateIndex)}`);
  }
  return templateIndex;
}

function readDescString(desc, key) {
  try {
    const value = desc[key];
    return isNonEmptyString(value) ? value : null;
  } catch {
    return null;
  }
}

function readDescInteger(desc, key) {
  try {
    const value = desc[key];
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

export function deriveAir1RuntimeTemplateId(decodedTemplate, options = {}) {
  const opts = normalizeOptions(options, 'deriveAir1RuntimeTemplateId');
  const desc = assertPlainObjectInput(unwrapTemplateDescriptor(decodedTemplate) || decodedTemplate, 'deriveAir1RuntimeTemplateId');
  if (isNonEmptyString(opts.templateId)) return opts.templateId;

  const namespace = resolveNamespace(opts, desc);
  const templateIndex = resolveTemplateIndex(opts, desc);
  const numericId = readDescInteger(desc, 'templateId');
  const keyRaw = readDescInteger(desc, 'templateKeyU32');
  const keyU32 = keyRaw !== null ? keyRaw >>> 0 : null;
  const templateSourceId = readDescString(desc, 'templateSourceId');
  const variantKey = readDescString(desc, 'variantKey');

  if (opts.preferSourceId === true && templateSourceId) {
    const variant = variantKey || `i${templateIndex}`;
    return `${namespace}:${templateSourceId}#${variant}#i${templateIndex}`;
  }

  // Prefer package string identity: SEC_STRINGS templateSourceId + variantKey disambiguate u32 templateId
  // collisions across merged packages (e.g. lk2 per-game packages all starting templateId at 0x100000).
  if (templateSourceId) {
    if (variantKey) {
      return `${namespace}:${templateSourceId}#${variantKey}`;
    }
    return `${namespace}:${templateSourceId}#variantless-i${templateIndex}`;
  }

  if (numericId !== null) return `${namespace}:tpl:${numericId}#i${templateIndex}`;
  if (keyU32 !== null) return `${namespace}:key:${keyU32}#i${templateIndex}`;
  return `${namespace}:index:${templateIndex}`;
}

export function deriveAir1ComponentShapeKey(decodedTemplate, options = {}) {
  const opts = normalizeOptions(options, 'deriveAir1ComponentShapeKey');
  const desc = assertPlainObjectInput(unwrapTemplateDescriptor(decodedTemplate) || decodedTemplate, 'deriveAir1ComponentShapeKey');
  if (isNonEmptyString(opts.componentShapeKey)) return opts.componentShapeKey;
  const namespace = resolveNamespace(opts, desc);
  const descShapeKey = readDescString(desc, 'componentShapeKey');
  if (descShapeKey) return `${namespace}:${descShapeKey}`;
  const keyRaw = readDescInteger(desc, 'templateKeyU32');
  if (keyRaw !== null) return `air1.shape:${namespace}:${keyRaw >>> 0}`;
  const sourceId = readDescString(desc, 'templateSourceId');
  const descIndex = readDescInteger(desc, 'templateIndex');
  const source = sourceId || `t${descIndex !== null && descIndex > 0 ? descIndex : 0}`;
  const variantKey = readDescString(desc, 'variantKey') || 'default';
  return `air1.shape:${namespace}:${source}#${variantKey}`;
}

function assertIntegerDefaultRange(value, Ctor, label) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new RangeError(`${label}: expected integer default, got ${describeValueType(value)}`);
  }
  if (Ctor === Uint32Array && (value < 0 || value > 0xffffffff)) {
    throw new RangeError(`${label}: expected u32 integer in [0, 4294967295], got ${value}`);
  }
  if (Ctor === Int32Array && (value < -0x80000000 || value > 0x7fffffff)) {
    throw new RangeError(`${label}: expected i32 integer in [-2147483648, 2147483647], got ${value}`);
  }
  if (Ctor === Uint16Array && (value < 0 || value > 0xffff)) {
    throw new RangeError(`${label}: expected u16 integer in [0, 65535], got ${value}`);
  }
  if (Ctor === Uint8Array && (value < 0 || value > 0xff)) {
    throw new RangeError(`${label}: expected u8 integer in [0, 255], got ${value}`);
  }
  return value === 0 ? 0 : value;
}

function readDefaults(desc) {
  let src = {};
  try {
    src = desc.defaultBytes || desc.defaults || {};
  } catch {
    throw new TypeError('adaptAir1TemplateForRuntime: expected an M27 decoded template descriptor (with defaultBytes and slots)');
  }
  const toArray = (value, Ctor, label) => {
    if (value === undefined || value === null) return new Ctor(0);
    let isView = false;
    try {
      isView = ArrayBuffer.isView(value);
    } catch {
      throw new TypeError(`${label}: expected array or TypedArray`);
    }
    if (isView) {
      let buffer = value.buffer;
      if (isDetachedBuffer(buffer)) throw new TypeError(`${label}: detached ArrayBuffer`);
      try {
        return new Ctor(value);
      } catch {
        throw new TypeError(`${label}: detached ArrayBuffer`);
      }
    }
    if (Array.isArray(value)) {
      const out = new Ctor(value.length);
      for (let i = 0; i < value.length; i += 1) {
        let element;
        try {
          element = value[i];
        } catch {
          throw new TypeError(`${label}: expected array or TypedArray`);
        }
        if (Ctor === Float32Array) {
          if (typeof element !== 'number') {
            throw new TypeError(`${label}[${i}]: expected f32 number, got ${describeValueType(element)}`);
          }
        } else {
          assertIntegerDefaultRange(element, Ctor, `${label}[${i}]`);
        }
        out[i] = element;
      }
      return out;
    }
    throw new TypeError(`${label}: expected array or TypedArray`);
  };
  let i32Raw;
  let f32Raw;
  let u32Raw;
  let u16Raw;
  let u8Raw;
  try {
    i32Raw = src.i32 !== undefined ? src.i32 : src.defaultI32;
    f32Raw = src.f32 !== undefined ? src.f32 : src.defaultF32;
    u32Raw = src.u32 !== undefined ? src.u32 : src.defaultU32;
    u16Raw = src.u16 !== undefined ? src.u16 : src.defaultU16;
    u8Raw = src.u8 !== undefined ? src.u8 : src.defaultU8;
  } catch {
    throw new TypeError('adaptAir1TemplateForRuntime: expected an M27 decoded template descriptor (with defaultBytes and slots)');
  }
  return {
    f32: toArray(f32Raw, Float32Array, 'defaultBytes.f32'),
    u32: toArray(u32Raw, Uint32Array, 'defaultBytes.u32'),
    i32: i32Raw !== undefined ? toArray(i32Raw, Int32Array, 'defaultBytes.i32') : null,
    u16: toArray(u16Raw, Uint16Array, 'defaultBytes.u16'),
    u8: toArray(u8Raw, Uint8Array, 'defaultBytes.u8'),
  };
}

function poolByteLengthsOf(defaults) {
  return {
    f32: defaults.f32.byteLength,
    u32: defaults.u32.byteLength + (defaults.i32 ? defaults.i32.byteLength : 0),
    u16: defaults.u16.byteLength,
    u8: defaults.u8.byteLength,
  };
}

function readDefaultAt(poolKey, byteOffset, defaults) {
  if (poolKey === 'f32') {
    const i = byteOffset / 4;
    return i >= 0 && i < defaults.f32.length ? defaults.f32[i] : 0;
  }
  if (poolKey === 'u32') {
    const i = byteOffset / 4;
    if (i >= 0 && i < defaults.u32.length) return defaults.u32[i];
    if (defaults.i32) {
      const ii = i - defaults.u32.length;
      if (ii >= 0 && ii < defaults.i32.length) return defaults.i32[ii] >>> 0;
    }
    return 0;
  }
  if (poolKey === 'u16') {
    const i = byteOffset / 2;
    return i >= 0 && i < defaults.u16.length ? defaults.u16[i] : 0;
  }
  if (poolKey === 'u8') {
    return byteOffset >= 0 && byteOffset < defaults.u8.length ? defaults.u8[byteOffset] : 0;
  }
  return 0;
}

function normalizeTargetCode(rawSlot) {
  const t = rawSlot.targetType !== undefined ? rawSlot.targetType : rawSlot.targetTypeCode;
  if (typeof t === 'number') return Object.prototype.hasOwnProperty.call(POOL_FOR_VALUE_TYPE_CODE, t) ? t : null;
  if (typeof t === 'string') return VALUE_TYPE_CODES[t.toLowerCase()] || null;
  return null;
}

function normalizeSlotKindName(rawSlot) {
  const candidates = [rawSlot.type, rawSlot.slotType, rawSlot.kind, rawSlot.slotKind];
  for (const c of candidates) {
    if (typeof c === 'number' && KIND_NAMES[c]) return KIND_NAMES[c];
    if (typeof c === 'string' && isNonEmptyString(c)) return c.toLowerCase();
  }
  return null;
}

function normalizePatchTuple(entry, label) {
  let offset;
  let vt;
  let value;
  let isArray = false;
  try {
    isArray = Array.isArray(entry);
  } catch {
    throw new TypeError(`${label}: patch entry must be an array or object`);
  }
  if (isArray) {
    try {
      offset = entry[0];
      vt = entry[1];
      value = entry[2];
    } catch {
      throw new TypeError(`${label}: patch entry must be an array or object`);
    }
  } else if (isPlainObject(entry)) {
    try {
      offset = entry.slotByteOffsetInPool !== undefined ? entry.slotByteOffsetInPool
        : entry.byteOffsetInPool !== undefined ? entry.byteOffsetInPool
          : entry.byteOffset !== undefined ? entry.byteOffset : entry.offset;
      vt = entry.valueType !== undefined ? entry.valueType : (entry.valueTypeCode !== undefined ? entry.valueTypeCode : entry.type);
      value = entry.value;
    } catch {
      throw new TypeError(`${label}: patch entry must be an array or object`);
    }
  } else {
    throw new TypeError(`${label}: patch entry must be an array or object`);
  }
  if (typeof vt === 'string') vt = VALUE_TYPE_CODES[vt.toLowerCase()];
  if (!POOL_FOR_VALUE_TYPE_CODE[vt]) {
    const shown = typeof vt === 'number' ? String(vt) : describeValueType(vt);
    throw new Error(`${label}: unsupported patch valueType '${shown}'`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    const shown = typeof offset === 'number' ? String(offset) : describeValueType(offset);
    throw new RangeError(`${label}: patch byteOffset must be a non-negative integer, got ${shown}`);
  }
  return [offset, vt, value];
}

function extractAir1Entries(state, label) {
  if (state === undefined || state === null) return [];
  let stateIsArray = false;
  try {
    stateIsArray = Array.isArray(state);
  } catch {
    throw new TypeError(`${label}: state descriptor must be an object or entry array`);
  }
  if (stateIsArray) return state.map((e, i) => normalizePatchTuple(e, `${label}[${i}]`));
  if (!isPlainObject(state)) throw new TypeError(`${label}: state descriptor must be an object or entry array`);
  let entriesField;
  let patchesField;
  let opsField;
  try {
    entriesField = state.entries;
    patchesField = state.patches;
    opsField = state.ops;
  } catch {
    throw new TypeError(`${label}: state descriptor must be an object or entry array`);
  }
  if (Array.isArray(entriesField)) return entriesField.map((e, i) => normalizePatchTuple(e, `${label}.entries[${i}]`));
  if (Array.isArray(patchesField)) return patchesField.map((e, i) => normalizePatchTuple(e, `${label}.patches[${i}]`));

  const ops = opsField;
  let iteratorFn;
  try {
    iteratorFn = ops != null && typeof ops !== 'string' ? ops[Symbol.iterator] : undefined;
  } catch {
    throw new TypeError(`${label}: state descriptor requires entries, patches or ops`);
  }
  if (!ops || typeof iteratorFn !== 'function') {
    throw new TypeError(`${label}: state descriptor requires entries, patches or ops`);
  }
  const out = [];
  let opIdx = 0;
  let opList;
  try {
    opList = Array.from(ops);
  } catch {
    throw new TypeError(`${label}: state descriptor requires entries, patches or ops`);
  }
  for (const op of opList) {
    const opLabel = `${label}.ops[${opIdx++}]`;
    let code;
    let opIsArray = false;
    try {
      opIsArray = Array.isArray(op);
      code = opIsArray ? op[0] : (op && typeof op === 'object' ? (op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type)) : undefined);
    } catch {
      throw new TypeError(`${opLabel}: op must be an array or object`);
    }
    if (code === APPLY_STATE_PATCH) {
      let table;
      let base = 0;
      try {
        if (opIsArray) {
          const second = op[1];
          let secondIsTable = false;
          try {
            secondIsTable = second != null && typeof second !== 'number' && typeof second !== 'string' && typeof second[Symbol.iterator] === 'function';
          } catch {
            secondIsTable = false;
          }
          if (secondIsTable) table = second;
          else {
            base = second === undefined || second === null ? 0 : second;
            table = op[2];
          }
        } else {
          table = op.patches !== undefined ? op.patches : (op.patchTable !== undefined ? op.patchTable : (op.table !== undefined ? op.table : op.patch));
          base = op.instanceByteOffset !== undefined ? op.instanceByteOffset : (op.baseByteOffset !== undefined ? op.baseByteOffset : (op.byteOffsetInPool || 0));
        }
      } catch {
        throw new TypeError(`${opLabel}: APPLY_STATE_PATCH requires table`);
      }
      let tableIterator;
      try {
        tableIterator = table != null && typeof table !== 'string' ? table[Symbol.iterator] : undefined;
      } catch {
        tableIterator = undefined;
      }
      if (!table || typeof tableIterator !== 'function') throw new TypeError(`${opLabel}: APPLY_STATE_PATCH requires table`);
      if (!Number.isInteger(base) || base < 0) {
        const shown = typeof base === 'number' ? String(base) : describeValueType(base);
        throw new RangeError(`${opLabel}: patch byteOffset must be a non-negative integer, got ${shown}`);
      }
      let tableList;
      try {
        tableList = Array.from(table);
      } catch {
        throw new TypeError(`${opLabel}: APPLY_STATE_PATCH requires table`);
      }
      for (const e of tableList) {
        const [off, vt, val] = normalizePatchTuple(e, opLabel);
        out.push([off + base, vt, val]);
      }
    } else if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
      const vt = code === SET_F32 ? 1 : code === SET_U32 ? 2 : 3;
      let off;
      let val;
      try {
        off = opIsArray ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset);
        val = opIsArray ? op[2] : op.value;
      } catch {
        throw new TypeError(`${opLabel}: op must be an array or object`);
      }
      out.push([off, vt, val]);
    } else if (code === SET_VISIBLE) {
      let off;
      let raw;
      try {
        off = opIsArray ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset);
        raw = opIsArray ? op[2] : (op.value !== undefined ? op.value : op.visible);
      } catch {
        throw new TypeError(`${opLabel}: op must be an array or object`);
      }
      const val = raw === true ? 1 : raw === false ? 0 : raw;
      if (val !== 0 && val !== 1) {
        throw new RangeError(`${opLabel}: SET_VISIBLE value must be boolean or 0/1, got ${typeof val === 'number' ? String(val) : describeValueType(val)}`);
      }
      out.push([off, PATCH_VALUE_TYPES.U16, val]);
    } else {
      const shown = typeof code === 'number' || typeof code === 'string' ? String(code) : describeValueType(code);
      throw new Error(`${opLabel}: unsupported state op opcode ${shown}`);
    }
  }
  return out;
}

function computeRegionsFromFields(fields) {
  const maxBytes = { f32: 0, u32: 0, i32: 0, u16: 0, u8: 0 };
  for (const f of fields) {
    const end = f.byteOffset + FIELD_BYTES[f.type];
    if (end > maxBytes[f.type]) maxBytes[f.type] = end;
  }
  const regions = {};
  let cursor = 0;
  for (const type of REGION_ORDER) {
    const base = align4(cursor);
    regions[type] = { base, bytes: maxBytes[type], count: maxBytes[type] / FIELD_BYTES[type] };
    cursor = base + maxBytes[type];
  }
  return regions;
}

function translateEntryToM20(entry, regions, label) {
  const [off, vt, rawValue] = entry;
  const poolKey = POOL_FOR_VALUE_TYPE_CODE[vt];
  const base = regions[poolKey].base;
  const bpe = FIELD_BYTES[poolKey];
  if (off % bpe !== 0) throw new RangeError(`${label}: AIR1 patch offset ${off} is not ${bpe}-byte aligned for ${poolKey}`);
  if (vt === PATCH_VALUE_TYPES.F32) {
    if (typeof rawValue !== 'number') {
      throw new TypeError(`${label}: value for f32 must be a number, got ${typeof rawValue}`);
    }
    const value = Math.fround(rawValue);
    if (!Number.isFinite(value)) throw new RangeError(`${label}: f32 patch value ${rawValue} is not finite`);
    return { poolKey: 'f32', blockOffset: base + off, valueTypeCode: PATCH_VALUE_TYPES.F32, value, tableEntry: [base + off, PATCH_VALUE_TYPES.F32, value] };
  }
  if (vt === PATCH_VALUE_TYPES.I32) {
    // AIR1 stores I32 patches in the U32 pool (load-template VALUE_TYPE_POOL_KEY 3 -> 'u32').
    // M20 u32 fields take u32 integers, so write the exact two's-complement bit pattern.
    if (typeof rawValue !== 'number') {
      throw new TypeError(`${label}: value for i32 must be a number, got ${typeof rawValue}`);
    }
    if (!Number.isInteger(rawValue) || rawValue < -0x80000000 || rawValue > 0x7fffffff) {
      throw new RangeError(`${label}: i32 patch value must be an integer in [-2147483648, 2147483647], got ${rawValue}`);
    }
    const bits = rawValue >>> 0;
    return { poolKey: 'u32', blockOffset: base + off, valueTypeCode: PATCH_VALUE_TYPES.U32, value: bits, tableEntry: [base + off, PATCH_VALUE_TYPES.U32, bits] };
  }
  if (vt === 6) {
    // AIR1 stores I16 patches in the U16 pool; M20 u16 fields take unsigned 16-bit integers.
    if (typeof rawValue !== 'number') {
      throw new TypeError(`${label}: value for i16 must be a number, got ${typeof rawValue}`);
    }
    if (!Number.isInteger(rawValue) || rawValue < -0x8000 || rawValue > 0x7fff) {
      throw new RangeError(`${label}: i16 patch value must be an integer in [-32768, 32767], got ${rawValue}`);
    }
    const bits = rawValue < 0 ? rawValue + 0x10000 : rawValue;
    return { poolKey: 'u16', blockOffset: base + off, valueTypeCode: PATCH_VALUE_TYPES.U16, value: bits, tableEntry: [base + off, PATCH_VALUE_TYPES.U16, bits] };
  }
  if (typeof rawValue !== 'number') {
    throw new TypeError(`${label}: value for ${poolKey} must be a number, got ${describeValueType(rawValue)}`);
  }
  if (poolKey === 'u32' || poolKey === 'i32') {
    if (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > 0xffffffff) {
      throw new RangeError(`${label}: ${poolKey} patch value must be an integer in [0, 4294967295], got ${rawValue}`);
    }
    const value = rawValue === 0 ? 0 : rawValue;
    return { poolKey, blockOffset: base + off, valueTypeCode: vt, value, tableEntry: [base + off, vt, value] };
  }
  if (poolKey === 'u16') {
    if (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > 0xffff) {
      throw new RangeError(`${label}: u16 patch value must be an integer in [0, 65535], got ${rawValue}`);
    }
    const value = rawValue === 0 ? 0 : rawValue;
    return { poolKey, blockOffset: base + off, valueTypeCode: vt, value, tableEntry: [base + off, vt, value] };
  }
  if (poolKey === 'u8') {
    if (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > 0xff) {
      throw new RangeError(`${label}: u8 patch value must be an integer in [0, 255], got ${rawValue}`);
    }
    const value = rawValue === 0 ? 0 : rawValue;
    return { poolKey, blockOffset: base + off, valueTypeCode: vt, value, tableEntry: [base + off, vt, value] };
  }
  return { poolKey, blockOffset: base + off, valueTypeCode: vt, value: rawValue, tableEntry: [base + off, vt, rawValue] };
}

const RESOLVE_PACKAGE_ERROR = 'buildRuntimeTemplatesFromAir1: expected AIR1 Uint8Array/ArrayBuffer, openTemplateDescriptors array, openTemplatePackage object, or { descriptors }';

function resolvePackageDescriptorList(input, options) {
  if (isBinaryInput(input)) {
    const bytes = toUint8Array(input, 'buildRuntimeTemplatesFromAir1');
    const validateFn = options.validateAir1BytesFn || validateAir1Bytes;
    const openAllFn = options.openTemplateDescriptorsFn || openTemplateDescriptors;
    let validation = null;
    if (options.validate !== false) {
      validation = validateFn(bytes, options.validationOptions);
      if (validation && validation.ok === false) {
        const codes = (Array.isArray(validation.errors) ? validation.errors : [])
          .map((e) => {
            try {
              return e && (e.code || e.message) ? String(e.code || e.message) : describeValueType(e);
            } catch {
              return describeValueType(e);
            }
          }).join(', ');
        throw new Error(`buildRuntimeTemplatesFromAir1: validateAir1Bytes failed (${codes})`);
      }
    }
    const loaderOptions = options.loaderOptions || {};
    const descriptors = openAllFn(bytes, loaderOptions);
    return { descriptors, bytes, validation, sourceKind: 'bytes' };
  }

  let inputIsArray = false;
  try {
    inputIsArray = Array.isArray(input);
  } catch {
    throw new TypeError(RESOLVE_PACKAGE_ERROR);
  }
  if (inputIsArray) {
    for (let i = 0; i < input.length; i += 1) {
      let item;
      try {
        item = input[i];
      } catch {
        throw new TypeError(`buildRuntimeTemplatesFromAir1: descriptors[${i}] is not an M27 template descriptor`);
      }
      if (!isAir1TemplateDescriptor(item)) {
        throw new TypeError(`buildRuntimeTemplatesFromAir1: descriptors[${i}] is not an M27 template descriptor`);
      }
    }
    return { descriptors: input, bytes: null, validation: null, sourceKind: 'descriptors' };
  }

  let inputObject = false;
  try {
    inputObject = Boolean(input && typeof input === 'object');
  } catch {
    inputObject = false;
  }
  if (inputObject) {
    if (isAir1TemplateDescriptor(input)) {
      return { descriptors: [input], bytes: null, validation: null, sourceKind: 'single-template' };
    }
    let envelopeDescriptors;
    let envelopeTemplates;
    let envelopeValidation;
    let envelopeBytes;
    try {
      envelopeDescriptors = input.descriptors;
      envelopeTemplates = input.templates;
      envelopeValidation = input.validation;
      envelopeBytes = input.bytes;
    } catch {
      throw new TypeError(RESOLVE_PACKAGE_ERROR);
    }
    if (envelopeDescriptors && Array.isArray(envelopeDescriptors)) {
      return { descriptors: envelopeDescriptors, bytes: null, validation: envelopeValidation || null, sourceKind: 'descriptors-envelope' };
    }
    if (envelopeTemplates && Array.isArray(envelopeTemplates) && envelopeDescriptors === undefined) {
      const list = envelopeTemplates.map((item) => {
        if (isAir1TemplateDescriptor(item)) return item;
        try {
          return item && item.desc;
        } catch {
          return null;
        }
      });
      if (list.every(isAir1TemplateDescriptor)) {
        return { descriptors: list, bytes: null, validation: envelopeValidation || null, sourceKind: 'templates-envelope' };
      }
    }
    if (isBinaryInput(envelopeBytes)) {
      return resolvePackageDescriptorList(envelopeBytes, options);
    }
  }

  throw new TypeError(RESOLVE_PACKAGE_ERROR);
}

function adaptSingleTemplate(decodedTemplate, options) {
  const opts = normalizeOptions(options, 'adaptAir1TemplateForRuntime');
  const desc = unwrapTemplateDescriptor(decodedTemplate);
  if (!desc) {
    throw new TypeError('adaptAir1TemplateForRuntime: expected an M27 decoded template descriptor (with defaultBytes and slots)');
  }

  const defaults = readDefaults(desc);
  const poolLengths = poolByteLengthsOf(defaults);
  const syntheticSlotOffsets = ((desc.flags || 0) & TEMPLATE_FLAG_SYNTHETIC_SLOTS) !== 0;

  let templateId;
  let componentShapeKey;
  let skeletonElementCount;
  try {
    const optTemplateId = opts.templateId;
    const optComponentShapeKey = opts.componentShapeKey;
    const optSkeletonElementCount = opts.skeletonElementCount;
    const optNamespace = opts.namespace;
    0;
    templateId = optTemplateId !== undefined
      ? (isNonEmptyString(optTemplateId) ? optTemplateId : (() => { throw new TypeError('options.templateId must be a non-empty string'); })())
      : deriveAir1RuntimeTemplateId(desc, { namespace: optNamespace, preferSourceId: opts.preferSourceId, includeIndexSuffix: opts.includeIndexSuffix, templateIndex: readDescInteger(desc, 'templateIndex') });
    componentShapeKey = optComponentShapeKey !== undefined
      ? optComponentShapeKey
      : deriveAir1ComponentShapeKey(desc, { namespace: optNamespace, componentShapeKey: readDescString(desc, 'componentShapeKey') });
    skeletonElementCount = optSkeletonElementCount !== undefined ? optSkeletonElementCount : (readDescInteger(desc, 'nodeCount') ?? 0);
  } catch (err) {
    if (err instanceof TypeError && (err.message.startsWith('options.templateId') || err.message.startsWith('namespace must be a string')
      || err.message.startsWith('deriveAir1RuntimeTemplateId:') || err.message.startsWith('deriveAir1ComponentShapeKey:')
      || err.message.includes('componentShapeKey must be a non-empty string'))) throw err;
    if (err instanceof RangeError && err.message.startsWith('deriveAir1RuntimeTemplateId:')) throw err;
    if (err instanceof TypeError && err.message.includes('expected a decoded AIR1')) throw err;
    throw new TypeError('namespace must be a string');
  }
  if (!isNonEmptyString(componentShapeKey)) throw new TypeError(`${templateId}: componentShapeKey must be a non-empty string`);
  if (!Number.isInteger(skeletonElementCount) || skeletonElementCount < 0) {
    throw new RangeError(`${templateId}: skeletonElementCount must be a non-negative integer`);
  }

  const label = `template '${templateId}'`;
  const unmappedPolicy = opts.unmappedSlotsPolicy !== undefined
    ? opts.unmappedSlotsPolicy
    : (opts.strictSlots === true ? 'error' : 'record');
  assertOptionEnum(unmappedPolicy, VALID_UNMAPPED_POLICIES, `${label} unmappedSlotsPolicy`);
  const contentPolicy = opts.contentFieldPolicy === undefined ? 'slot-offset' : opts.contentFieldPolicy;
  assertOptionEnum(contentPolicy, VALID_CONTENT_POLICIES, `${label} contentFieldPolicy`);
  const multiStatePolicy = opts.statePatchBinding === undefined ? 'first-slot' : opts.statePatchBinding;
  assertOptionEnum(multiStatePolicy, VALID_STATE_BINDING_POLICIES, `${label} statePatchBinding`);
  const stateIndexMode = opts.statePatchIndexMode === undefined ? 'auto' : opts.statePatchIndexMode;
  assertOptionEnum(stateIndexMode, VALID_STATE_INDEX_MODES, `${label} statePatchIndexMode`);
  const synthesizeTextWidthFields = opts.synthesizeTextWidthFields !== false;

  const warnings = [];
  if (syntheticSlotOffsets) {
    warnings.push('synthetic-slot-offsets: AIR1 template flags bit0 (0x01, synthetic-layout-v1) is set; slot byteOffsets are compiler synthetic placeholders, M20 mount is protocol-structural only and not pixel-verified');
  }

  const cells = { f32: new Map(), u32: new Map(), u16: new Map(), u8: new Map() };
  const addCell = (poolKey, byteOffset, defaultValue) => {
    const bpe = FIELD_BYTES[poolKey];
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % bpe !== 0) {
      throw new RangeError(`${label}: ${poolKey} field offset ${byteOffset} is not a non-negative multiple of ${bpe}`);
    }
    if (!cells[poolKey].has(byteOffset)) {
      cells[poolKey].set(byteOffset, {
        poolKey,
        byteOffset,
        defaultValue: defaultValue !== undefined ? defaultValue : readDefaultAt(poolKey, byteOffset, defaults),
        forceName: null,
      });
    }
    return cells[poolKey].get(byteOffset);
  };

  for (let off = 0; off + 4 <= poolLengths.f32; off += 4) addCell('f32', off);
  for (let off = 0; off + 4 <= poolLengths.u32; off += 4) addCell('u32', off);
  for (let off = 0; off + 2 <= poolLengths.u16; off += 2) addCell('u16', off);
  for (let off = 0; off < poolLengths.u8; off += 1) addCell('u8', off);

  const rawSlots = Array.isArray(desc.slots) ? desc.slots : [];
  const infos = rawSlots.map((s, i) => {
    if (!isPlainObject(s)) throw new TypeError(`${label}: slots[${i}] must be an object`);
    const byteOffset = s.byteOffset !== undefined ? s.byteOffset : (s.fieldByteOffset !== undefined ? s.fieldByteOffset : s.fieldByteOffsetInInstanceBlock);
    const targetTypeCode = normalizeTargetCode(s);
    const poolKey = targetTypeCode !== null ? POOL_FOR_VALUE_TYPE_CODE[targetTypeCode] : null;
    const slotFlags = s.slotFlags !== undefined ? s.slotFlags : (s.flags || 0);
    const iso = s.intrinsicWidthIsolation !== undefined ? Boolean(s.intrinsicWidthIsolation) : (slotFlags & 1) !== 0;
    return {
      raw: s,
      localIndex: i,
      name: isNonEmptyString(s.name) ? s.name : `slot_${i}`,
      effectiveName: isNonEmptyString(s.name) ? s.name : `slot_${i}`,
      type: normalizeSlotKindName(s),
      byteOffset,
      targetTypeCode,
      poolKey,
      targetTypeName: s.targetType !== undefined ? (typeof s.targetType === 'string' ? s.targetType : poolKey) : poolKey,
      slotFlags,
      intrinsicWidthIsolation: iso,
    };
  });

  const slotNamesSeen = new Set();
  for (const info of infos) {
    if (slotNamesSeen.has(info.effectiveName)) {
      info.effectiveName = `${info.effectiveName}__${info.localIndex}`;
      warnings.push(`duplicate-slot-name: slot '${info.name}' renamed to '${info.effectiveName}' to satisfy M20 unique slot names`);
    }
    slotNamesSeen.add(info.effectiveName);
  }

  const unmappedSlots = [];
  const markUnmapped = (info, reasonCode, reason, extra = {}) => {
    const rec = {
      name: info.effectiveName,
      inputName: info.name,
      slotIndex: info.localIndex,
      type: info.type,
      targetType: info.targetTypeName,
      byteOffset: Number.isInteger(info.byteOffset) ? info.byteOffset : null,
      intrinsicWidthIsolation: info.intrinsicWidthIsolation,
      ownerNodeLocalIndex: info.raw.ownerNodeLocalIndex !== undefined ? info.raw.ownerNodeLocalIndex : null,
      reasonCode,
      reason,
      ...extra,
    };
    unmappedSlots.push(rec);
    if (unmappedPolicy === 'error') {
      throw new Error(`${label}: slot '${info.effectiveName}' (AIR1 index ${info.localIndex}, type '${info.type}') cannot be adapted [${reasonCode}]: ${reason}`);
    }
  };

  // Conventional visibleFlag offset: first visibility u16 offset (prefer 0), or explicit option, relocated off non-visibility u16 spans.
  const visCandidates = infos
    .filter((x) => x.type === 'visibility' && x.targetTypeCode === 4 && Number.isInteger(x.byteOffset) && x.byteOffset >= 0 && x.byteOffset % 2 === 0)
    .map((x) => x.byteOffset)
    .sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : a - b));
  let visibleFieldOffset = opts.visibleFieldOffset !== undefined
    ? opts.visibleFieldOffset
    : (visCandidates.length > 0 ? visCandidates[0] : 0);
  if (!Number.isInteger(visibleFieldOffset) || visibleFieldOffset < 0 || visibleFieldOffset % 2 !== 0) {
    throw new RangeError(`${label}: visibleFieldOffset must be a non-negative 2-byte aligned integer, got ${visibleFieldOffset}`);
  }
  if (opts.visibleFieldOffset === undefined && !visCandidates.includes(visibleFieldOffset)) {
    // visibleFieldOffset still defaults to 0 / visCandidates[0].
  }

  const nonVisU16Spans = infos
    .filter((x) => x.type !== 'visibility' && x.poolKey === 'u16' && Number.isInteger(x.byteOffset))
    .map((x) => [x.byteOffset, x.byteOffset + 2])
    .sort((a, b) => a[0] - b[0]);
  const overlapsNonVis = (off) => nonVisU16Spans.some(([a, b]) => off < b && off + 2 > a);
  if (overlapsNonVis(visibleFieldOffset)) {
    let candidate = 0;
    while (overlapsNonVis(candidate)) candidate += 2;
    warnings.push(`visible-field-offset-relocated: conventional visibleFlag moved from u16 offset ${visibleFieldOffset} to ${candidate} to avoid overlapping a non-visibility slot`);
    visibleFieldOffset = candidate;
  }

  const visCell = addCell('u16', visibleFieldOffset, opts.visibleFieldDefault !== undefined ? (opts.visibleFieldDefault ? 1 : 0) : (visibleFieldOffset < poolLengths.u16 ? readDefaultAt('u16', visibleFieldOffset, defaults) : 1));
  if (opts.visibleFieldDefault !== undefined) visCell.defaultValue = opts.visibleFieldDefault ? 1 : 0;
  visCell.forceName = 'visibleFlag';

  // Content field selection for text slots.
  // Default policy 'slot-offset': a u32 text slot binds its content field to its OWN AIR1 slot.byteOffset
  // in the u32 pool (which already holds defaultBytes.u32[byteOffset/4] as its default contentId).
  // Explicit 'dedicated' (or 'dedicated-extension') allocates an appended extension u32 cell instead.
  const explicitContentOffsetOption = opts.contentFieldByteOffset !== undefined
    ? opts.contentFieldByteOffset
    : opts.contentByteOffset;
  if (opts.contentFieldByteOffset !== undefined && opts.contentByteOffset !== undefined
    && opts.contentFieldByteOffset !== opts.contentByteOffset) {
    throw new RangeError(`${label}: options.contentFieldByteOffset (${opts.contentFieldByteOffset}) and options.contentByteOffset (${opts.contentByteOffset}) disagree`);
  }

  const nonTextU32Spans = infos
    .filter((x) => (x.type === 'state' || x.type === 'image') && x.poolKey === 'u32' && Number.isInteger(x.byteOffset))
    .map((x) => [x.byteOffset, x.byteOffset + 4]);
  const overlapsNonTextU32Slot = (o) => nonTextU32Spans.some(([a, b]) => o < b && o + 4 > a);

  const initialU32PoolByteLength = poolLengths.u32;
  let nextExtensionU32 = align4(initialU32PoolByteLength);
  const allocateAppendedU32Cell = () => {
    const off = nextExtensionU32;
    nextExtensionU32 += 4;
    addCell('u32', off, 0);
    poolLengths.u32 = Math.max(poolLengths.u32, off + 4);
    return off;
  };

  const claimExplicitContentOffset = (rawOff, originLabel, info) => {
    if (!Number.isInteger(rawOff) || rawOff < 0 || rawOff % 4 !== 0) {
      throw new RangeError(`${label}: slot '${info.effectiveName}' explicit ${originLabel} must be a non-negative 4-byte aligned integer, got ${rawOff}`);
    }
    const off = rawOff;
    if (off + 4 > initialU32PoolByteLength) {
      addCell('u32', off, 0);
      if (nextExtensionU32 < off + 4) nextExtensionU32 = align4(off + 4);
      poolLengths.u32 = Math.max(poolLengths.u32, off + 4);
      warnings.push(`content-offset-beyond-defaults: slot '${info.effectiveName}' explicit ${originLabel} ${off} is outside defaultBytes.u32 byteLength ${initialU32PoolByteLength}; declared a zero-initialized u32 field at offset ${off}`);
    }
    if (overlapsNonTextU32Slot(off)) {
      warnings.push(`content-offset-explicit-overlap-non-text: slot '${info.effectiveName}' explicit ${originLabel} ${off} overlaps a state/image slot u32 offset`);
    }
    return { offset: off, origin: 'explicit-option' };
  };

  const resolveContentFieldForTextSlot = (info, contentPolicyValue, claimedOffsets, resolvedTextContentOffsets) => {
    if (contentPolicyValue === 'none') return null;

    const slotExplicit = info.raw.contentByteOffset !== undefined
      ? info.raw.contentByteOffset
      : (info.raw.contentFieldByteOffset !== undefined ? info.raw.contentFieldByteOffset : undefined);
    if (explicitContentOffsetOption !== undefined) {
      return claimExplicitContentOffset(explicitContentOffsetOption, 'options.contentFieldByteOffset/contentByteOffset', info);
    }
    if (slotExplicit !== undefined) {
      return claimExplicitContentOffset(slotExplicit, 'slot.contentByteOffset', info);
    }

    if (contentPolicyValue === 'slot-offset' && info.poolKey === 'u32') {
      const ownOffset = info.byteOffset;
      if (ownOffset % 4 !== 0) {
        markUnmapped(info, 'invalid-byte-offset', `u32 text slot byteOffset ${ownOffset} is not 4-byte aligned`);
        return null;
      }
      const nonTextConflict = overlapsNonTextU32Slot(ownOffset);
      const priorTextConflict = claimedOffsets.has(ownOffset);
      if (!nonTextConflict && !priorTextConflict) {
        if (ownOffset + 4 > initialU32PoolByteLength) {
          addCell('u32', ownOffset, 0);
          poolLengths.u32 = Math.max(poolLengths.u32, ownOffset + 4);
        }
        return { offset: ownOffset, origin: 'slot-offset' };
      }
      const fallbackOff = allocateAppendedU32Cell();
      const conflictWith = nonTextConflict ? 'a state/image slot u32 field' : 'an earlier mapped text slot content field';
      warnings.push(`content-offset-conflict-fallback: text slot '${info.effectiveName}' AIR1 u32 byteOffset ${ownOffset} is already used by ${conflictWith}; bound content field to appended extension u32 offset ${fallbackOff} to avoid cross-slot writes`);
      return { offset: fallbackOff, origin: 'conflict-fallback' };
    }

    if (contentPolicyValue === 'dedicated' || contentPolicyValue === 'dedicated-extension') {
      return { offset: allocateAppendedU32Cell(), origin: 'dedicated-extension' };
    }

    if (contentPolicyValue === 'shared' || contentPolicyValue === 'shared-only') {
      const firstText = infos.find((x) => x.type === 'text' && resolvedTextContentOffsets.has(x.localIndex));
      const firstOff = firstText ? resolvedTextContentOffsets.get(firstText.localIndex) : undefined;
      if (firstOff !== undefined && firstOff !== null) return { offset: firstOff, origin: 'shared-first-text-content' };
      return { offset: allocateAppendedU32Cell(), origin: 'dedicated-extension' };
    }

    // 'first-fit' or 'slot-offset' for f32-typed text slots (whose AIR1 byteOffset is an f32 width offset,
    // so contentId needs its own separate u32 cell): pick lowest unclaimed pool cell not used by state/image slots,
    // falling back to an appended extension cell.
    for (let c = 0; c + 4 <= initialU32PoolByteLength; c += 4) {
      if (claimedOffsets.has(c)) continue;
      if (overlapsNonTextU32Slot(c)) continue;
      return { offset: c, origin: 'paired-u32-field' };
    }
    return { offset: allocateAppendedU32Cell(), origin: 'paired-u32-field' };
  };

  // Derived f32 width fields for text slots whose AIR1 slot itself is u32 content (e.g. M37 compiled-ir packages).
  // Never overlap any real AIR1 f32 pool default byte and never collide with another derived width field:
  // place sequentially after max(poolByteLengths.f32, highest declared f32 byte end).
  let nextDerivedF32 = align4(poolLengths.f32);
  const allocateDerivedF32 = () => {
    const off = nextDerivedF32;
    nextDerivedF32 += 4;
    addCell('f32', off, 0);
    poolLengths.f32 = Math.max(poolLengths.f32, off + 4);
    return off;
  };

  const claimedContentOffsets = new Set();
  const resolvedTextContentOffsets = new Map();
  const runtimeSlotPlans = [];
  for (const info of infos) {
    const { type, byteOffset, poolKey, targetTypeCode } = info;

    if (!type || !Object.prototype.hasOwnProperty.call(AIR1_SLOT_EXPECTED_TARGET, type)) {
      markUnmapped(info, 'unsupported-slot-kind', `unsupported AIR1 slot kind '${String(type)}'`);
      continue;
    }
    if (type !== 'text' && info.intrinsicWidthIsolation) {
      markUnmapped(info, 'intrinsic-width-isolation-non-text', 'slotFlags bit0 intrinsicWidthIsolation is set on a non-text slot; M20 normalizeTemplateDescriptor only allows it on text slots');
      continue;
    }
    if (!Number.isInteger(byteOffset) || byteOffset < 0) {
      markUnmapped(info, 'invalid-byte-offset', `slot byteOffset ${String(byteOffset)} is not a non-negative integer`);
      continue;
    }

    if (type === 'text') {
      let widthOffset = null;
      let widthMapping = null;
      if (targetTypeCode === PATCH_VALUE_TYPES.F32 || poolKey === 'f32') {
        widthOffset = byteOffset;
        widthMapping = 'air1-f32-offset';
      } else {
        const explicitWidth = info.raw.widthByteOffset !== undefined ? info.raw.widthByteOffset
          : (info.raw.textWidthByteOffset !== undefined ? info.raw.textWidthByteOffset : opts.textWidthFieldByteOffset);
        if (explicitWidth !== undefined && explicitWidth !== null) {
          widthOffset = explicitWidth;
          widthMapping = 'explicit-width-option';
        } else if (synthesizeTextWidthFields) {
          widthOffset = allocateDerivedF32();
          widthMapping = 'synthesized-f32-width-field';
        }
      }

      if (widthOffset === null || widthOffset === undefined) {
        markUnmapped(
          info,
          'text-f32-width-offset-missing',
          `AIR1 text slot targetType is '${String(info.targetTypeName)}' (byteOffset ${byteOffset} in ${poolKey} pool); M20 text main fieldName must be f32 width and synthesizeTextWidthFields:false forbids deriving a separate f32 field`,
        );
        continue;
      }
      if (!Number.isInteger(widthOffset) || widthOffset < 0 || widthOffset % 4 !== 0) {
        markUnmapped(info, 'invalid-text-width-offset', `text f32 width offset ${widthOffset} is not a non-negative 4-byte aligned integer`);
        continue;
      }

      const contentPlan = resolveContentFieldForTextSlot(info, contentPolicy, claimedContentOffsets, resolvedTextContentOffsets);
      if (!contentPlan || contentPlan.offset === null || contentPlan.offset === undefined) {
        markUnmapped(info, 'text-content-field-unavailable', `M20 text slot requires a u32 contentFieldName; contentFieldPolicy='${contentPolicy}' supplied no u32 content offset`, { contentFieldPolicy: contentPolicy });
        continue;
      }
      const contentOffset = contentPlan.offset;
      claimedContentOffsets.add(contentOffset);
      resolvedTextContentOffsets.set(info.localIndex, contentOffset);

      addCell('f32', widthOffset);
      addCell('u32', contentOffset);
      const isBoundToOwnAir1U32SlotOffset = poolKey === 'u32' && contentOffset === byteOffset;
      runtimeSlotPlans.push({
        name: info.effectiveName,
        inputName: info.name,
        localIndex: info.localIndex,
        type: 'text',
        widthOffset,
        contentOffset,
        air1ByteOffset: byteOffset,
        air1TargetType: info.targetTypeName,
        widthMapping,
        contentMapping: isBoundToOwnAir1U32SlotOffset ? 'air1-u32-slot-offset' : 'separate-u32-content-field',
        contentMappingOrigin: contentPlan.origin,
        intrinsicWidthIsolation: info.intrinsicWidthIsolation,
        slotFlags: info.slotFlags,
        ownerNodeLocalIndex: info.raw.ownerNodeLocalIndex ?? null,
        min: info.raw.min !== undefined ? info.raw.min : null,
        max: info.raw.max !== undefined ? info.raw.max : null,
        param0: info.raw.param0 || 0,
        param1: info.raw.param1 || 0,
        param2: info.raw.param2 || 0,
      });
      continue;
    }

    if (type === 'progress') {
      if (targetTypeCode !== PATCH_VALUE_TYPES.F32 || poolKey !== 'f32') {
        markUnmapped(info, 'slot-target-type-mismatch', `M20 progress slot main field must be f32; AIR1 slot targetType is '${String(info.targetTypeName)}'`);
        continue;
      }
      addCell('f32', byteOffset);
      runtimeSlotPlans.push(makeSimpleSlotPlan(info, byteOffset));
      continue;
    }

    if (type === 'image') {
      if (targetTypeCode !== PATCH_VALUE_TYPES.U32 || poolKey !== 'u32') {
        markUnmapped(info, 'slot-target-type-mismatch', `M20 image slot main field must be u32; AIR1 slot targetType is '${String(info.targetTypeName)}'`);
        continue;
      }
      addCell('u32', byteOffset);
      runtimeSlotPlans.push(makeSimpleSlotPlan(info, byteOffset));
      continue;
    }

    if (type === 'state') {
      if (targetTypeCode !== PATCH_VALUE_TYPES.U32 || poolKey !== 'u32') {
        markUnmapped(info, 'slot-target-type-mismatch', `M20 state slot main field must be u32; AIR1 slot targetType is '${String(info.targetTypeName)}'`);
        continue;
      }
      addCell('u32', byteOffset);
      runtimeSlotPlans.push(makeSimpleSlotPlan(info, byteOffset));
      continue;
    }

    if (type === 'visibility') {
      if (targetTypeCode !== PATCH_VALUE_TYPES.U16 || poolKey !== 'u16') {
        markUnmapped(info, 'slot-target-type-mismatch', `M20 visibility slot must reference u16 visibleFlag; AIR1 slot targetType is '${String(info.targetTypeName)}'`);
        continue;
      }
      if (byteOffset !== visibleFieldOffset) {
        markUnmapped(
          info,
          'visibility-non-conventional-u16-offset',
          `visibility slot targets AIR1 u16 byteOffset ${byteOffset}, but M20 normalizeTemplateDescriptor forces every visibility slot to field 'visibleFlag' (u16 offset ${visibleFieldOffset} here) and rejects any other u16 field name`,
          { boundVisibleFieldOffset: visibleFieldOffset },
        );
        continue;
      }
      addCell('u16', byteOffset);
      runtimeSlotPlans.push(makeSimpleSlotPlan(info, byteOffset));
      continue;
    }
  }

  // Conventional fields: rect.x0..y1 at free f32 offsets (M20 default 0, not overlapping AIR1 f32 defaults),
  // visibleFlag forced on visibleFieldOffset, content on a dedicated free u32 cell (not a slot-bound u32 field).
  {
    const f32Intervals = () => Array.from(cells.f32.values()).map((c) => [c.byteOffset, c.byteOffset + 4]).sort((a, b) => a[0] - b[0]);
    for (const name of CONVENTIONAL_F32) {
      const off = findFreeOffset(f32Intervals(), 4);
      const cell = addCell('f32', off, 0);
      cell.forceName = name;
      cell.defaultValue = 0;
    }

    const reservedU32 = new Set();
    for (const p of runtimeSlotPlans) {
      if (p.type === 'state' || p.type === 'image') reservedU32.add(p.byteOffset);
      if (p.type === 'text') reservedU32.add(p.contentOffset);
    }
    const preferredContentOff = opts.conventionalContentOffset !== undefined ? opts.conventionalContentOffset : null;
    let convContentOff = preferredContentOff;
    if (convContentOff === null) {
      convContentOff = findFreeOffset(
        Array.from(reservedU32).sort((a, b) => a - b).map((o) => [o, o + 4]),
        4,
      );
      if (cells.u32.size > 0 && convContentOff >= poolLengths.u32) {
        convContentOff = poolLengths.u32;
      }
    }
    const convU32Cell = addCell('u32', convContentOff, convContentOff < poolByteLengthsOf(defaults).u32 ? readDefaultAt('u32', convContentOff, defaults) : 0);
    convU32Cell.forceName = 'content';
  }

  // Ensure patch target offsets have declared fields of matching type (zero-filled extension cells when patch
  // writes past defaultBytes length; load-time bounds check in M27 allows this when default array wasn't explicit).
  const states = Array.isArray(desc.states) ? desc.states : [];
  const statePlanTargets = planStatePatchTargets(opts, statePlanSlots(runtimeSlotPlans), states, multiStatePolicy, unmappedPolicy, label, warnings);

  // Pre-extract patch entries to compute region bases accurately.
  const perPlanEntries = new Map();
  for (const p of statePlanTargets) {
    if (p.m20StatePatch) continue;
    perPlanEntries.set(p.plan, (p.states || []).map((st, idx) => extractAir1Entries(st, `${label} statePatch[${idx}](stateId=${st.stateId})`)));
  }

  // Temporary regions to find max pool offsets referenced by patches, extend fields if needed, then recompute exact regions.
  for (const entryLists of perPlanEntries.values()) {
    for (const list of entryLists) {
      for (const [off, vt] of list) {
        const poolKey = POOL_FOR_VALUE_TYPE_CODE[vt];
        const bpe = FIELD_BYTES[poolKey];
        if (!Number.isInteger(off) || off < 0 || off % bpe !== 0) {
          throw new RangeError(`${label}: patch entry offset ${off} is not ${bpe}-byte aligned for ${poolKey}`);
        }
        // Ensure cell exists at exact offset (or covering cell when bpe < existing spacing is impossible since spacing == bpe).
        addCell(poolKey, off);
      }
    }
  }

  // Sort pool maps by byteOffset and materialize unique field names (conventional names preserved).
  const fields = [];
  const nameTaken = new Set();
  const fieldNameAtPoolOffset = { f32: new Map(), u32: new Map(), u16: new Map(), u8: new Map() };
  for (const poolKey of ['f32', 'u32', 'u16', 'u8']) {
    const ordered = Array.from(cells[poolKey].values()).sort((a, b) => a.byteOffset - b.byteOffset);
    for (const cell of ordered) {
      let name = cell.forceName;
      if (!name) {
        const baseName = `air1.${poolKey}.${cell.byteOffset}`;
        name = baseName;
        let n = 1;
        while (nameTaken.has(name)) name = `${baseName}_${n++}`;
      } else if (nameTaken.has(name)) {
        throw new Error(`${label}: conventional field name '${name}' collides with another field at offset ${cell.byteOffset}`);
      }
      nameTaken.add(name);
      fieldNameAtPoolOffset[poolKey].set(cell.byteOffset, name);
      fields.push({ name, type: poolKey, default: cell.defaultValue, byteOffset: cell.byteOffset });
    }
  }

  const regions = computeRegionsFromFields(fields);

  const runtimeSlots = [];
  const stateBindingBySlotName = new Map();
  const patchedPlans = statePlanTargets.map((t) => t.plan);

  for (const p of runtimeSlotPlans) {
    const slot = { name: p.name, type: p.type };
    if (p.type === 'text') {
      slot.fieldName = fieldNameAtPoolOffset.f32.get(p.widthOffset);
      slot.fieldOffset = p.widthOffset;
      slot.contentFieldName = fieldNameAtPoolOffset.u32.get(p.contentOffset);
      slot.contentFieldOffset = p.contentOffset;
      slot.intrinsicWidthIsolation = p.intrinsicWidthIsolation;
    } else if (p.type === 'visibility') {
      slot.fieldName = 'visibleFlag';
      slot.fieldOffset = p.byteOffset;
    } else {
      slot.fieldName = fieldNameAtPoolOffset[p.type === 'progress' ? 'f32' : 'u32'].get(p.byteOffset);
      slot.fieldOffset = p.byteOffset;
    }

    if (p.type === 'state' && patchedPlans.includes(p)) {
      const targetPlan = statePlanTargets.find((t) => t.plan === p);
      if (targetPlan.m20StatePatch) {
        // M20-shaped caller patch: translate AIR1-pool entry offsets [slotByteOffsetInPool, valueType, value]
        // only if caller marked air1Offsets=true; otherwise pass through M20-native statePatch verbatim.
        if (targetPlan.m20StatePatch.air1Offsets === true) {
          const rawLists = targetPlan.m20StatePatch.patchesPerState;
          if (!Array.isArray(rawLists)) {
            throw new TypeError(`${label}: options.statePatch.patchesPerState must be an array`);
          }
          const lists = rawLists.map((list, i) => {
            if (!Array.isArray(list)) {
              throw new TypeError(`${label}: options.statePatch.patchesPerState[${i}] must be an array`);
            }
            return list.map((e) => translateEntryToM20(normalizePatchTuple(e, `statePatch[${i}]`), regions, label).tableEntry);
          });
          slot.statePatch = { stateCount: targetPlan.m20StatePatch.stateCount, patchesPerState: lists };
        } else {
          slot.statePatch = targetPlan.m20StatePatch;
        }
        stateBindingBySlotName.set(p.name, {
          stateIds: Object.freeze(Array.from({ length: slot.statePatch.stateCount }, (_, i) => i)),
          indexMode: 'm20-native',
          stateCount: slot.statePatch.stateCount,
        });
      } else {
        const built = buildM20StatePatch(targetPlan.states, regions, label, stateIndexMode);
        slot.statePatch = built.statePatch;
        stateBindingBySlotName.set(p.name, {
          stateIds: built.stateIds,
          indexMode: built.indexMode,
          stateCount: slot.statePatch.stateCount,
          sourceIndices: targetPlan.states.map((_, i) => i),
        });
      }
    }
    runtimeSlots.push(slot);
  }

  // Run M20's real validator now — throws on any inconsistency instead of returning a broken descriptor.
  normalizeTemplateDescriptor(descriptorObject());

  function descriptorObject() {
    return {
      templateId,
      componentShapeKey,
      skeletonElementCount,
      fields,
      slots: runtimeSlots,
    };
  }

  const descriptor = descriptorObject();

  const slotMetadata = Object.freeze(runtimeSlots.map((s) => {
    const p = runtimeSlotPlans.find((x) => x.name === s.name);
    const binding = stateBindingBySlotName.get(s.name) || null;
    return Object.freeze({
      name: s.name,
      inputName: p.inputName,
      localIndex: p.localIndex,
      type: s.type,
      fieldName: s.fieldName || null,
      contentFieldName: s.contentFieldName || null,
      fieldByteOffset: s.fieldOffset !== undefined ? s.fieldOffset : null,
      contentFieldByteOffset: s.contentFieldOffset !== undefined ? s.contentFieldOffset : null,
      air1ByteOffset: p.air1ByteOffset,
      air1TargetType: p.air1TargetType,
      widthMapping: p.widthMapping || null,
      contentMapping: p.contentMapping || null,
      contentMappingOrigin: p.contentMappingOrigin || null,
      intrinsicWidthIsolation: Boolean(s.intrinsicWidthIsolation),
      slotFlags: p.slotFlags,
      ownerNodeLocalIndex: p.ownerNodeLocalIndex,
      min: p.min,
      max: p.max,
      param0: p.param0,
      param1: p.param1,
      param2: p.param2,
      stateIds: binding ? binding.stateIds : null,
      stateCount: binding ? binding.stateCount : 0,
      statePatchIndexMode: binding ? binding.indexMode : null,
    });
  }));

  const unmappedFrozen = Object.freeze(unmappedSlots.map((u) => Object.freeze(u)));
  const canMount = unmappedFrozen.length === 0;
  const mappedTypes = {};
  for (const s of runtimeSlots) mappedTypes[s.type] = (mappedTypes[s.type] || 0) + 1;

  const mountability = Object.freeze({
    canMountInM20: true,
    directMount: canMount,
    fullSlotMapping: canMount,
    mappedSlotCount: runtimeSlots.length,
    totalAir1SlotCount: rawSlots.length,
    mappedTypes: Object.freeze(mappedTypes),
    l1TextSlotCount: runtimeSlots.filter((s) => s.type === 'text' && s.intrinsicWidthIsolation).length,
    nonIsolatedTextSlotCount: runtimeSlots.filter((s) => s.type === 'text' && !s.intrinsicWidthIsolation).length,
    unmappedSlotCount: unmappedFrozen.length,
    syntheticSlotOffsets,
    summary: canMount
      ? (syntheticSlotOffsets
        ? `all ${runtimeSlots.length} slots structurally bound to M20; flags bit0 marks synthetic-layout-v1 offsets (not pixel-verified)`
        : `all ${runtimeSlots.length} slots bound to M20 InstanceStore fields`)
      : `${runtimeSlots.length}/${rawSlots.length} slots bound; ${unmappedFrozen.length} unmapped (${unmappedFrozen.map((u) => `${u.name}:${u.reasonCode}`).join(', ')})`,
  });

  const air1 = Object.freeze({
    bridgeVersion: AIR1_BRIDGE_VERSION,
    templateIndex: desc.templateIndex !== undefined ? desc.templateIndex : null,
    templateIdU32: typeof desc.templateId === 'number' ? desc.templateId : null,
    templateKeyU32: Number.isInteger(desc.templateKeyU32) ? desc.templateKeyU32 : null,
    templateSourceId: desc.templateSourceId !== undefined ? desc.templateSourceId : null,
    templateSourceStrIdx: desc.templateSourceStrIdx !== undefined ? desc.templateSourceStrIdx : null,
    variantKey: desc.variantKey !== undefined ? desc.variantKey : null,
    variantOfTemplateId: desc.variantOfTemplateId !== undefined ? desc.variantOfTemplateId : null,
    flags: desc.flags || 0,
    syntheticSlotOffsets,
    schemaHash: desc.schemaHash !== undefined ? desc.schemaHash : null,
    engineHash: desc.engineHash !== undefined ? desc.engineHash : null,
    fontProfileHash: desc.fontProfileHash !== undefined ? desc.fontProfileHash : null,
    formatVersion: desc.formatVersion !== undefined ? desc.formatVersion : null,
    specVersion: desc.specVersion !== undefined ? desc.specVersion : null,
    stateIds: states.map((st, i) => (Number.isInteger(st.stateId) ? st.stateId : i)),
    statePatchStart: desc.statePatchStart !== undefined ? desc.statePatchStart : null,
    statePatchCount: desc.statePatchCount !== undefined ? desc.statePatchCount : states.length,
    defaultByteOffsets: desc.defaultByteOffsets ? { ...desc.defaultByteOffsets } : null,
    defaultByteLengths: desc.defaultByteLengths ? { ...desc.defaultByteLengths } : null,
    poolByteLengths: { ...poolByteLengthsOf(defaults) },
  });

  const report = Object.freeze({
    bridgeVersion: AIR1_BRIDGE_VERSION,
    templateId,
    componentShapeKey,
    skeletonElementCount,
    air1,
    slotMetadata,
    unmappedSlots: unmappedFrozen,
    warnings: Object.freeze(warnings.slice()),
    canMount,
    mountability,
    mappedSlotCount: runtimeSlots.length,
    totalAir1SlotCount: rawSlots.length,
    unmappedSlotCount: unmappedFrozen.length,
  });

  Object.defineProperties(descriptor, {
    report: { value: report, enumerable: false, writable: false, configurable: false },
    slotMetadata: { value: slotMetadata, enumerable: false, writable: false, configurable: false },
    unmappedSlots: { value: unmappedFrozen, enumerable: false, writable: false, configurable: false },
    warnings: { value: report.warnings, enumerable: false, writable: false, configurable: false },
    canMount: { value: canMount, enumerable: false, writable: false, configurable: false },
    mountability: { value: mountability, enumerable: false, writable: false, configurable: false },
    air1: { value: air1, enumerable: false, writable: false, configurable: false },
  });

  return Object.freeze(descriptor);
}

function makeSimpleSlotPlan(info, byteOffset) {
  return {
    name: info.effectiveName,
    inputName: info.name,
    localIndex: info.localIndex,
    type: info.type,
    byteOffset,
    air1ByteOffset: info.byteOffset,
    air1TargetType: info.targetTypeName,
    intrinsicWidthIsolation: info.intrinsicWidthIsolation,
    slotFlags: info.slotFlags,
    ownerNodeLocalIndex: info.raw.ownerNodeLocalIndex ?? null,
    min: info.raw.min !== undefined ? info.raw.min : null,
    max: info.raw.max !== undefined ? info.raw.max : null,
    param0: info.raw.param0 || 0,
    param1: info.raw.param1 || 0,
    param2: info.raw.param2 || 0,
  };
}

function statePlanSlots(runtimeSlotPlans) {
  return runtimeSlotPlans.filter((p) => p.type === 'state');
}

function planStatePatchTargets(opts, statePlans, states, multiStatePolicy, unmappedPolicy, label, warnings) {
  const out = [];
  if (opts.statePatch !== undefined && opts.statePatch !== null) {
    const sp = opts.statePatch;
    if (!isPlainObject(sp)) throw new TypeError(`${label}: options.statePatch must be an object`);
    if (statePlans.length === 0) {
      if (unmappedPolicy === 'error') throw new Error(`${label}: options.statePatch supplied but template has no mappable u32 state slot`);
      warnings.push('state-patch-ignored-no-state-slot: options.statePatch could not be bound because template has no mappable u32 state slot');
      return out;
    }
    let target = statePlans[0];
    if (sp.targetSlotName !== undefined) {
      target = statePlans.find((p) => p.name === sp.targetSlotName);
      if (!target) throw new Error(`${label}: statePatch.targetSlotName '${sp.targetSlotName}' is not a mapped state slot`);
    }
    if (Array.isArray(sp.states)) {
      out.push({ plan: target, states: sp.states });
    } else if (Number.isInteger(sp.stateCount) && Array.isArray(sp.patchesPerState)) {
      out.push({ plan: target, m20StatePatch: sp });
    } else {
      throw new TypeError(`${label}: options.statePatch must provide { states } (AIR1 entries) or { stateCount, patchesPerState } (M20 shape)`);
    }
    return out;
  }

  if (states.length === 0) return out;
  if (statePlans.length === 0) {
    warnings.push(`state-patches-unbound-no-state-slot: AIR1 template carries ${states.length} statePatch record(s) (stateIds=${states.map((s) => s.stateId).join(',')}) but 0 mappable u32 state slots (AIR1 statePatch table is template-scoped with no slot binding key); pass options.statePatchTargetSlotName on a template with a state slot to bind them`);
    return out;
  }
  if (multiStatePolicy === 'error' && statePlans.length > 1 && opts.statePatchTargetSlotName === undefined) {
    throw new Error(`${label}: ${statePlans.length} state slots share template-scoped AIR1 statePatch table; set statePatchTargetSlotName or statePatchBinding`);
  }

  let targets;
  if (opts.statePatchTargetSlotName !== undefined && opts.statePatchTargetSlotName !== null) {
    const found = statePlans.find((p) => p.name === opts.statePatchTargetSlotName);
    if (!found) throw new Error(`${label}: statePatchTargetSlotName '${opts.statePatchTargetSlotName}' is not a mapped state slot (${statePlans.map((p) => p.name).join(', ')})`);
    targets = [found];
  } else if (multiStatePolicy === 'all') {
    targets = statePlans;
  } else {
    targets = [statePlans[0]];
  }

  for (const t of targets) out.push({ plan: t, states });
  if (targets.length === 1 && statePlans.length > 1) {
    warnings.push(`state-patches-bound-to-first-state-slot: AIR1 statePatch table is template-scoped without slot key; bound ${states.length} patch(es) to state slot '${targets[0].name}' (${statePlans.length} state slots total)`);
  }
  return out;
}

function buildM20StatePatch(states, regions, label, indexMode) {
  const stateIds = states.map((st, i) => (Number.isInteger(st.stateId) && st.stateId >= 0 ? st.stateId : i));
  const compiled = states.map((st, i) =>
    extractAir1Entries(st, `${label}.state[${i}](stateId=${stateIds[i]})`).map((e) =>
      translateEntryToM20(e, regions, `${label}.state[${i}]`).tableEntry,
    ),
  );

  const denseZeroBased = stateIds.every((id, i) => id === i);
  let effectiveMode = indexMode;
  if (indexMode === 'auto') {
    effectiveMode = denseZeroBased ? 'slot-index' : 'state-id';
  }

  let stateCount;
  let patchesPerState;
  if (effectiveMode === 'slot-index') {
    stateCount = Math.max(states.length, 1);
    patchesPerState = compiled.length ? compiled : new Array(stateCount).fill(null).map(() => []);
  } else {
    const maxId = Math.max(0, ...stateIds);
    if (maxId > 65536) {
      if (indexMode === 'state-id') {
        throw new RangeError(`${label}: max stateId ${maxId} exceeds statePatchIndexMode 'state-id' limit 65536; use statePatchIndexMode:'slot-index'`);
      }
      effectiveMode = 'slot-index';
      stateCount = Math.max(states.length, 1);
      patchesPerState = compiled.length ? compiled : new Array(stateCount).fill(null).map(() => []);
    } else {
      const seenStateIds = new Set();
      for (let i = 0; i < stateIds.length; i += 1) {
        const id = stateIds[i];
        if (seenStateIds.has(id)) {
          throw new RangeError(`${label}: duplicate stateId ${id} in statePatch table cannot be mapped by state-id; use statePatchIndexMode:'slot-index'`);
        }
        seenStateIds.add(id);
      }
      stateCount = Math.max(maxId + 1, 1);
      patchesPerState = new Array(stateCount).fill(null).map(() => []);
      compiled.forEach((list, i) => {
        patchesPerState[stateIds[i]] = list;
      });
    }
  }

  return {
    statePatch: { stateCount, patchesPerState },
    stateIds: Object.freeze(stateIds.slice()),
    indexMode: effectiveMode,
  };
}

function findFreeOffset(intervals, size) {
  let candidate = 0;
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  for (const [a, b] of sorted) {
    if (candidate + size <= a) return candidate;
    if (candidate < b) candidate = Math.ceil(b / size) * size;
  }
  return candidate;
}

export function adaptAir1TemplateForRuntime(decodedTemplate, options = {}) {
  const opts = normalizeOptions(options, 'adaptAir1TemplateForRuntime');
  const descriptor = adaptSingleTemplate(decodedTemplate, opts);
  if (opts.envelope === true || opts.returnEnvelope === true) {
    return Object.freeze({
      descriptor,
      templateId: descriptor.templateId,
      componentShapeKey: descriptor.componentShapeKey,
      skeletonElementCount: descriptor.skeletonElementCount,
      fields: descriptor.fields,
      slots: descriptor.slots,
      report: descriptor.report,
      slotMetadata: descriptor.slotMetadata,
      unmappedSlots: descriptor.unmappedSlots,
      warnings: descriptor.warnings,
      canMount: descriptor.canMount,
      mountability: descriptor.mountability,
      air1: descriptor.air1,
    });
  }
  return descriptor;
}

function registerDescriptorIfRequested(descriptor, options) {
  if (typeof options.registerTemplateFn === 'function') {
    options.registerTemplateFn(descriptor);
  }
}

export function buildRuntimeTemplatesFromAir1(packageOrBytesOrDescriptors, options = {}) {
  const opts = normalizeOptions(options, 'buildRuntimeTemplatesFromAir1');
  const resolved = resolvePackageDescriptorList(packageOrBytesOrDescriptors, opts);

  let descriptors = resolved.descriptors;
  if (opts.templateIndices !== undefined) {
    if (!Array.isArray(opts.templateIndices)) throw new TypeError('options.templateIndices must be an array of indices');
    descriptors = opts.templateIndices.map((idx) => {
      if (!Number.isInteger(idx) || idx < 0 || idx >= resolved.descriptors.length) {
        const shown = typeof idx === 'number' ? String(idx) : describeValueType(idx);
        throw new RangeError(`templateIndices entry ${shown} out of range [0, ${resolved.descriptors.length})`);
      }
      return resolved.descriptors[idx];
    });
  }
  if (opts.templateIdFilter !== undefined) {
    const pred = typeof opts.templateIdFilter === 'function'
      ? opts.templateIdFilter
      : (id) => id === opts.templateIdFilter;
    descriptors = descriptors.filter((d) => pred(d.templateId));
  }
  if (typeof opts.numericTemplateId === 'number') {
    descriptors = descriptors.filter((d) => d.templateId === opts.numericTemplateId);
  }

  const templates = [];
  const byTemplateId = new Map();
  const byNumericTemplateId = new Map();
  const reports = [];
  const unmappedSlots = [];
  const warnings = [];
  const seenRuntimeIds = new Map();
  const namespace = opts.namespace !== undefined ? opts.namespace : 'air1';

  if (descriptors.length > 1 && typeof opts.templateId === 'string' && opts.exactTemplateId === undefined && typeof opts.templateIdFn !== 'function') {
    throw new TypeError('buildRuntimeTemplatesFromAir1: options.templateId (string) targets a single template; for multiple templates pass numericTemplateId/templateIdFilter to select one, or templateIdFn(descriptor, index) to customize each ID');
  }

  for (let i = 0; i < descriptors.length; i += 1) {
    const d = descriptors[i];
    const perTemplateOpts = {
      ...opts,
      namespace,
      templateId: typeof opts.templateIdFn === 'function'
        ? opts.templateIdFn(d, i)
        : (opts.exactTemplateId !== undefined
          ? opts.exactTemplateId
          : (descriptors.length === 1 ? opts.templateId : undefined)),
    };
    if (opts.perTemplate && opts.perTemplate[d.templateIndex !== undefined ? d.templateIndex : i]) {
      Object.assign(perTemplateOpts, opts.perTemplate[d.templateIndex !== undefined ? d.templateIndex : i]);
    }

    const adapted = adaptSingleTemplate(d, perTemplateOpts);
    if (seenRuntimeIds.has(adapted.templateId)) {
      let occurrence = seenRuntimeIds.get(adapted.templateId) + 1;
      let finalId = `${adapted.templateId}#dup${occurrence}`;
      while (seenRuntimeIds.has(finalId)) {
        occurrence += 1;
        finalId = `${adapted.templateId}#dup${occurrence}`;
      }
      seenRuntimeIds.set(adapted.templateId, occurrence);
      seenRuntimeIds.set(finalId, 1);
      warnings.push(`duplicate-template-id-renamed: '${adapted.templateId}' occurred multiple times in package; renamed later instance to '${finalId}'`);
      pushResult(finalizeRenamedDescriptor(adapted, finalId));
    } else {
      seenRuntimeIds.set(adapted.templateId, 1);
      pushResult(adapted);
    }
  }

  function pushResult(descriptor) {
    templates.push(descriptor);
    byTemplateId.set(descriptor.templateId, descriptor);
    const numericId = descriptor.air1.templateIdU32;
    if (numericId !== null) {
      if (!byNumericTemplateId.has(numericId)) byNumericTemplateId.set(numericId, []);
      byNumericTemplateId.get(numericId).push(descriptor);
    }
    reports.push(descriptor.report);
    for (const u of descriptor.unmappedSlots) unmappedSlots.push({ templateId: descriptor.templateId, ...u });
    for (const w of descriptor.warnings) warnings.push(`${descriptor.templateId}: ${w}`);
    registerDescriptorIfRequested(descriptor, opts);
  }

  const summary = Object.freeze({
    sourceKind: resolved.sourceKind,
    namespace,
    byteLength: resolved.bytes ? resolved.bytes.byteLength : (resolved.descriptors[0]?.sourceByteLength ?? null),
    validationOk: resolved.validation ? Boolean(resolved.validation.ok) : null,
    validationWarnings: resolved.validation ? resolved.validation.warnings.slice() : [],
    templateCount: templates.length,
    // Mutually exclusive partition of templateCount:
    //   directMountTemplateCount     = canMount === true (all AIR1 slots mapped; 0 unmapped)
    //   partialMountTemplateCount    = canMount === false && mappedSlotCount > 0 (some mapped, some unmapped)
    //   unmappedOnlyTemplateCount    = canMount === false && mappedSlotCount === 0 (0 mapped slots)
    directMountTemplateCount: reports.filter((r) => r.canMount).length,
    partialMountTemplateCount: reports.filter((r) => !r.canMount && r.mappedSlotCount > 0).length,
    unmappedOnlyTemplateCount: reports.filter((r) => !r.canMount && r.mappedSlotCount === 0).length,
    mappedSlotCount: reports.reduce((acc, r) => acc + r.mappedSlotCount, 0),
    totalAir1SlotCount: reports.reduce((acc, r) => acc + r.totalAir1SlotCount, 0),
    unmappedSlotCount: unmappedSlots.length,
    syntheticTemplateCount: reports.filter((r) => r.air1.syntheticSlotOffsets).length,
    l1TextSlotCount: reports.reduce((acc, r) => acc + r.mountability.l1TextSlotCount, 0),
    nonIsolatedTextSlotCount: reports.reduce((acc, r) => acc + r.mountability.nonIsolatedTextSlotCount, 0),
    statePatchSlotCount: templates.reduce((acc, t) => acc + t.slots.filter((s) => s.type === 'state' && s.statePatch).length, 0),
  });

  if (opts.registry && typeof opts.registry.register === 'function') {
    for (const d of templates) opts.registry.register(d);
  }

  if (opts.envelope === true || opts.returnEnvelope === true) {
    return Object.freeze({
      templates,
      descriptors: templates,
      byTemplateId,
      byNumericTemplateId,
      reports: Object.freeze(reports.slice()),
      unmappedSlots: Object.freeze(unmappedSlots.slice()),
      warnings: Object.freeze(warnings.slice()),
      summary,
      validation: resolved.validation,
    });
  }

  const arrayResult = templates.slice();
  Object.defineProperties(arrayResult, {
    templates: { value: arrayResult, enumerable: false },
    descriptors: { value: arrayResult, enumerable: false },
    byTemplateId: { value: byTemplateId, enumerable: false },
    byNumericTemplateId: { value: byNumericTemplateId, enumerable: false },
    reports: { value: Object.freeze(reports.slice()), enumerable: false },
    unmappedSlots: { value: Object.freeze(unmappedSlots.slice()), enumerable: false },
    warnings: { value: Object.freeze(warnings.slice()), enumerable: false },
    summary: { value: summary, enumerable: false },
    validation: { value: resolved.validation, enumerable: false },
  });
  return arrayResult;
}

function finalizeRenamedDescriptor(original, newId) {
  const cloned = {
    templateId: newId,
    componentShapeKey: original.componentShapeKey,
    skeletonElementCount: original.skeletonElementCount,
    fields: original.fields,
    slots: original.slots,
  };
  const renamedReport = Object.freeze({ ...original.report, templateId: newId });
  Object.defineProperties(cloned, {
    report: { value: renamedReport, enumerable: false },
    slotMetadata: { value: original.slotMetadata, enumerable: false },
    unmappedSlots: { value: original.unmappedSlots, enumerable: false },
    warnings: { value: original.warnings, enumerable: false },
    canMount: { value: original.canMount, enumerable: false },
    mountability: { value: original.mountability, enumerable: false },
    air1: { value: original.air1, enumerable: false },
  });
  return Object.freeze(cloned);
}

// Convert a normalized M20 template's compiled statePatch batches into ops consumable
// directly by InstanceStore.writeSlotOps(handle, ops) and runtime.writeSlotOps(handle, ops).
// InstanceStore.writeSlotOps routes APPLY_STATE_PATCH entries by blockOffset (fieldByBlockOffset)
// and SET_F32/SET_U32/SET_VISIBLE by region-local byteOffset, so this op list works across regions.
export function materializeRuntimeStateOps(template, slotName, stateId) {
  let slotMap;
  let templateId;
  try {
    if (!template || typeof template !== 'object') {
      throw new TypeError('materializeRuntimeStateOps: expected a normalized M20 template (e.g. from registry.get or store.getTemplate)');
    }
    slotMap = template.slotMap;
    if (!slotMap || typeof slotMap.get !== 'function') {
      throw new TypeError('materializeRuntimeStateOps: expected a normalized M20 template (e.g. from registry.get or store.getTemplate)');
    }
    templateId = template.templateId;
  } catch (err) {
    if (err instanceof TypeError && err.message.startsWith('materializeRuntimeStateOps:')) throw err;
    throw new TypeError('materializeRuntimeStateOps: expected a normalized M20 template (e.g. from registry.get or store.getTemplate)');
  }
  if (typeof slotName !== 'string' || slotName.length === 0) {
    throw new TypeError('materializeRuntimeStateOps: slotName must be a non-empty string');
  }
  let slot;
  try {
    slot = slotMap.get(slotName);
  } catch {
    throw new TypeError('materializeRuntimeStateOps: expected a normalized M20 template (e.g. from registry.get or store.getTemplate)');
  }
  const templateLabel = typeof templateId === 'string' ? templateId : describeValueType(templateId);
  if (!slot) throw new Error(`materializeRuntimeStateOps: unknown slot '${slotName}' in template '${templateLabel}'`);
  let slotType;
  let statePatch;
  let slotNameValue;
  try {
    slotType = slot.type;
    statePatch = slot.statePatch;
    slotNameValue = slot.name;
  } catch {
    throw new Error(`materializeRuntimeStateOps: slot '${slotName}' in template '${templateLabel}' has no compiled statePatch`);
  }
  if (slotType !== 'state' || !statePatch) {
    throw new Error(`materializeRuntimeStateOps: slot '${slotName}' in template '${templateLabel}' has no compiled statePatch`);
  }
  let stateCount;
  let compiledBatchesPerState;
  try {
    stateCount = statePatch.stateCount;
    compiledBatchesPerState = statePatch.compiledBatchesPerState;
  } catch {
    throw new Error(`materializeRuntimeStateOps: slot '${slotName}' in template '${templateLabel}' has no compiled statePatch`);
  }
  if (!Number.isInteger(stateCount) || stateCount < 1
    || !Array.isArray(compiledBatchesPerState)
    || compiledBatchesPerState.length !== stateCount) {
    throw new Error(`materializeRuntimeStateOps: slot '${slotName}' in template '${templateLabel}' has no compiled statePatch`);
  }
  if (!Number.isInteger(stateId) || stateId < 0 || stateId >= stateCount) {
    const shown = typeof stateId === 'number' ? String(stateId) : describeValueType(stateId);
    throw new RangeError(`materializeRuntimeStateOps: stateId ${shown} out of range [0, ${stateCount}) for slot '${slotName}'`);
  }
  let batches;
  try {
    batches = compiledBatchesPerState[stateId];
  } catch {
    throw new TypeError(`materializeRuntimeStateOps: invalid compiled batch for slot '${slotName}' stateId ${stateId}`);
  }
  if (batches === null || batches === undefined) batches = [];
  let batchList;
  try {
    if (typeof batches === 'string' || typeof batches[Symbol.iterator] !== 'function') {
      throw new TypeError('not iterable');
    }
    batchList = Array.from(batches);
  } catch {
    throw new TypeError(`materializeRuntimeStateOps: invalid compiled batch for slot '${slotName}' stateId ${stateId}`);
  }
  const ops = [];
  for (let i = 0; i < batchList.length; i += 1) {
    const batch = batchList[i];
    let batchOps;
    try {
      if (!batch || typeof batch !== 'object') throw new TypeError('bad batch');
      batchOps = batch.ops;
      if (typeof batchOps === 'string' || !batchOps || typeof batchOps[Symbol.iterator] !== 'function') {
        throw new TypeError('bad batch ops');
      }
      const collected = Array.from(batchOps);
      for (const op of collected) ops.push(op);
    } catch {
      throw new TypeError(`materializeRuntimeStateOps: invalid compiled batch at index ${i} for slot '${slotName}' stateId ${stateId}`);
    }
  }
  return ops;
}
