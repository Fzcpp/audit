import { readF32, readI32, readU16, readU32 } from '../ir/bytes.mjs';
import {
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
} from '../ir/slots.mjs';
import {
  EXT_FLAG_HAS_MAX,
  EXT_FLAG_HAS_MIN,
  PATCH_VALUE_SPEC,
  SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION,
  STATE_PATCH_OP_STRIDE,
  normalizePatchValueType,
} from './format.mjs';

export function assertNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new RangeError(`${label}: expected non-negative safe integer, got ${value}`);
  }
  return value;
}

export function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${value}`);
  }
  return value;
}

export function assertU16(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${label}: expected u16 integer, got ${value}`);
  }
  return value;
}

export function validatePatchWrite(valueTypeCode, byteOffset, value, label = 'statePatch entry') {
  // PATCH_VALUE_SPEC keys are numbers, but object lookup coerces: '1'/true-ish keys
  // must not smuggle a string code through to writePatchEntry's strict switch.
  if (typeof valueTypeCode !== 'number') throw new Error(`${label}: unsupported patch valueType ${String(valueTypeCode)}`);
  const spec = PATCH_VALUE_SPEC[valueTypeCode];
  if (!spec) throw new Error(`${label}: unsupported patch valueType ${String(valueTypeCode)}`);
  assertNonNegInt(byteOffset, `${label} byteOffset`);
  // The 16B entry records slotByteOffsetInPool as a u32 field; offsets that do
  // not fit would pass collection and only fail later inside writePatchEntry.
  assertU32(byteOffset, `${label} byteOffset`);
  if (byteOffset % spec.alignment !== 0) {
    throw new RangeError(`${label}: byteOffset ${byteOffset} is not ${spec.alignment}-byte aligned for ${spec.name}`);
  }
  if (typeof value !== 'number') {
    throw new TypeError(`${label}: value for ${spec.name} must be a number, got ${typeof value}`);
  }
  if (spec.isFloat) {
    if (Number.isNaN(value)) throw new TypeError(`${label}: f32 value must not be NaN`);
    if (!Number.isFinite(value)) throw new TypeError(`${label}: f32 value must be a finite number`);
    if (!Number.isFinite(Math.fround(value))) throw new RangeError(`${label}: f32 value overflows float32 (${value})`);
  } else {
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      throw new RangeError(`${label}: value for ${spec.name} out of range [${spec.min}, ${spec.max}], got ${value}`);
    }
  }
  return { byteOffset, valueTypeCode, value: spec.isFloat ? Math.fround(value) : (value === 0 ? 0 : value), valueTypeName: spec.name };
}

export function normalizeSlotTargetType(targetType, label = 'slot targetType') {
  if (typeof targetType === 'number') {
    if (targetType === PATCH_VALUE_TYPES.F32 || targetType === PATCH_VALUE_TYPES.U32
      || targetType === PATCH_VALUE_TYPES.U16 || targetType === PATCH_VALUE_TYPES.U8) {
      return targetType;
    }
    throw new Error(`${label}: unsupported slot targetType code ${targetType} (expected f32/u32/u16/u8)`);
  }
  const code = normalizePatchValueType(targetType);
  if (code === PATCH_VALUE_TYPES.F32 || code === PATCH_VALUE_TYPES.U32
    || code === PATCH_VALUE_TYPES.U16 || code === PATCH_VALUE_TYPES.U8) {
    return code;
  }
  throw new Error(`${label}: unsupported slot targetType '${String(targetType)}' (expected 'f32'|'u32'|'u16'|'u8')`);
}

function normalizeTupleEntry(entry, label) {
  if (!Array.isArray(entry) || entry.length < 3) throw new TypeError(`${label}: patch tuple requires [slotByteOffsetInPool, valueType, value]`);
  const byteOffset = entry[0];
  const valueTypeCode = normalizePatchValueType(entry[1]);
  if (valueTypeCode === null) throw new Error(`${label}: unsupported patch valueType ${String(entry[1])}`);
  return validatePatchWrite(valueTypeCode, byteOffset, entry[2], label);
}

function normalizeEntryObject(entry, label) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError(`${label}: patch entry must be an array or object`);
  }
  // An object carrying both an entry shape (valueType/value) and a patch
  // table is ambiguous: applySlotOps reads bare `type` as an opcode
  // (type=APPLY_STATE_PATCH applies the table), so preferring the entry
  // here would silently drop patches the runtime reader would apply.
  // Fail closed instead of dropping either half.
  const tableField = entry.patches !== undefined ? 'patches'
    : entry.patchTable !== undefined ? 'patchTable'
      : entry.table !== undefined ? 'table'
        : entry.patch !== undefined ? 'patch' : null;
  if (tableField !== null) {
    throw new Error(`${label}: ambiguous patch object carries both an entry (valueType/value) and a '${tableField}' patch table; split it into a plain entry or an APPLY_STATE_PATCH op`);
  }
  const rawOffset = entry.slotByteOffsetInPool !== undefined ? entry.slotByteOffsetInPool
    : entry.byteOffsetInPool !== undefined ? entry.byteOffsetInPool
      : entry.byteOffset !== undefined ? entry.byteOffset : entry.offset;
  const rawType = entry.valueType !== undefined ? entry.valueType
    : entry.valueTypeCode !== undefined ? entry.valueTypeCode
      : entry.type !== undefined ? entry.type
        : entry.kind;
  const valueTypeCode = normalizePatchValueType(rawType);
  if (valueTypeCode === null) throw new Error(`${label}: unsupported patch valueType ${String(rawType)}`);
  // Bare numeric `type` is an opcode only in ops position; in patch-entry
  // position it names the value type (normalizePatchEntryOrOp routes here).
  // collectEntriesFromOps resolves the opcode reading BEFORE delegating, so
  // reaching this function from ops position already means the entry reading
  // won the pre-check (explicit valueType present, no table) — the only
  // remaining divergence is the symmetric hybrid: a SET_* numeric `type`
  // (1/2/3) contradicting an explicit valueType, which applySlotOps would
  // write with the opcode's type. That hybrid is rejected in ops position
  // (see the SET_* branch guard in collectEntriesFromOps); patch-entry
  // position keeps the documented entry precedence (explicit valueType
  // wins over `type`) pinned by the invariants tests. Agreeing numerics
  // and type=5 (SET_VISIBLE vs U8) with an explicit valueType are
  // unambiguous in both positions and unaffected.
  return validatePatchWrite(valueTypeCode, rawOffset, entry.value, label);
}

// 从 slots.mjs 的 op 输入（{op,byteOffset,value} / [opcode,byteOffset,value] / APPLY_STATE_PATCH 表）提取 16B entry 列表
export function collectEntriesFromOps(ops, label = 'statePatch.ops') {
  if (ops === undefined || ops === null) return [];
  if (typeof ops[Symbol.iterator] !== 'function') throw new TypeError(`${label}: expected iterable of ops`);
  const out = [];
  let index = 0;
  for (const item of ops) {
    const itemLabel = `${label}[${index}]`;
    index += 1;
    if (!item || (typeof item !== 'object' && !Array.isArray(item))) {
      throw new TypeError(`${itemLabel}: op must be an array or object`);
    }
    if (Array.isArray(item)) {
      const code = item[0];
      if (code === APPLY_STATE_PATCH) {
        const hasInlineTable = item[1] != null && typeof item[1] !== 'string' && typeof item[1][Symbol.iterator] === 'function';
        const table = hasInlineTable ? item[1] : item[2];
        if (!table || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') throw new TypeError(`${itemLabel}: APPLY_STATE_PATCH requires table`);
        const base = hasInlineTable ? 0 : (item[1] === undefined ? 0 : item[1]);
        assertNonNegInt(base, `${itemLabel} APPLY_STATE_PATCH basePoolOffset`);
        for (const entry of table) {
          const normalized = Array.isArray(entry) ? normalizeTupleEntry(entry, itemLabel) : normalizeEntryObject(entry, itemLabel);
          out.push(base === 0 ? normalized : validatePatchWrite(normalized.valueTypeCode, normalized.byteOffset + base, normalized.value, itemLabel));
        }
        continue;
      }
      if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
        out.push(validatePatchWrite(code === SET_F32 ? PATCH_VALUE_TYPES.F32 : code === SET_U32 ? PATCH_VALUE_TYPES.U32 : PATCH_VALUE_TYPES.I32, item[1], item[2], itemLabel));
        continue;
      }
      if (code === SET_VISIBLE) {
        throw new Error(`${itemLabel}: SET_VISIBLE is not a statePatch table valueType; encode visibility field writes with explicit 'u16'/'u8'/'u32' patch valueType`);
      }
      throw new Error(`${itemLabel}: unknown slot opcode ${String(code)}`);
    }

    // An entry-shaped object (valueType/valueTypeCode/kind present, no op/opcode)
    // carries its value type in `type`; resolving `type` as an opcode first would
    // collide PATCH_VALUE_TYPES.U8=5 with SET_VISIBLE=5 and drop the explicit
    // valueType entirely, diverging from patch-entry position / applySlotOps'
    // APPLY_STATE_PATCH entry branch. Bare numeric `type` without a value-type
    // field still resolves as an opcode (applySlotOps parity). A table field
    // makes the object an APPLY op instead (type=APPLY_STATE_PATCH applies the
    // table in applySlotOps); normalizeEntryObject rejects that hybrid as
    // ambiguous rather than silently dropping the table.
    const hasTableField = item.patches !== undefined || item.patchTable !== undefined
      || item.table !== undefined || item.patch !== undefined;
    if (item.op === undefined && item.opcode === undefined && !hasTableField
      && (item.valueType !== undefined || item.valueTypeCode !== undefined || item.kind !== undefined)) {
      // Symmetric hybrid: numeric `type` 1/2/3 is a SET_* opcode to
      // applySlotOps. When an explicit value-type field contradicts it, the
      // entry reading taken here would write a different type than the
      // runtime reader — reject instead of silently picking one. Agreeing
      // codes and type=5 (SET_VISIBLE vs U8) are unambiguous and pass.
      if (typeof item.type === 'number'
        && (item.type === SET_F32 || item.type === SET_U32 || item.type === SET_I32)) {
        const explicitRaw = item.valueType !== undefined ? item.valueType
          : item.valueTypeCode !== undefined ? item.valueTypeCode : item.kind;
        const explicitCode = normalizePatchValueType(explicitRaw);
        if (explicitCode !== null && explicitCode !== item.type) {
          throw new Error(`${itemLabel}: ambiguous patch object: type ${item.type} is the SET_* opcode but explicit valueType ${String(explicitRaw)} resolves to code ${explicitCode}; remove the conflicting field`);
        }
      }
      out.push(normalizeEntryObject(item, itemLabel));
      continue;
    }
    const code = item.op !== undefined ? item.op : item.opcode !== undefined ? item.opcode : item.type;
    if (code === APPLY_STATE_PATCH) {
      const table = item.patches !== undefined ? item.patches
        : item.patchTable !== undefined ? item.patchTable
          : item.table !== undefined ? item.table : item.patch;
      if (table !== undefined) {
        if (!table || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') throw new TypeError(`${itemLabel}: APPLY_STATE_PATCH patches must be iterable`);
        // A bare-`type` APPLY op that also carries entry fields (valueType/
        // value/offset) is the ambiguous hybrid normalizeEntryObject rejects;
        // an explicit op/opcode APPLY is unambiguous — extra fields are ignored
        // by applySlotOps too, so the table wins there as before.
        if (item.op === undefined && item.opcode === undefined
          && (item.valueType !== undefined || item.valueTypeCode !== undefined || item.kind !== undefined
            || item.value !== undefined)) {
          throw new Error(`${itemLabel}: ambiguous patch object carries both an entry (valueType/value) and a patch table; split it into a plain entry or an APPLY_STATE_PATCH op`);
        }
        // Base aliases mirror extractApplyStatePatchOperand (runtime/templates.mjs):
        // instanceByteOffset / baseByteOffset / byteOffsetInPool / offset.
        // NOTE: applySlotOps (ir/slots.mjs) and delta-probe honor only
        // instanceByteOffset/baseByteOffset as the APPLY base; byteOffsetInPool/
        // offset bases are builder-only aliases. Collected entries carry
        // absolute offsets into SEC_STATE_PATCH_OPS, so runtime readers never
        // re-read the builder input — the divergence only matters if the same
        // object is handed to both readers, which no in-repo producer does
        // (load-template emits instanceByteOffset/baseByteOffset).
        const base = item.instanceByteOffset !== undefined ? item.instanceByteOffset
          : item.baseByteOffset !== undefined ? item.baseByteOffset
            : item.byteOffsetInPool !== undefined ? item.byteOffsetInPool
              : item.offset !== undefined ? item.offset : 0;
        assertNonNegInt(base, `${itemLabel} APPLY_STATE_PATCH basePoolOffset`);
        for (const entry of table) {
          const normalized = Array.isArray(entry) ? normalizeTupleEntry(entry, itemLabel) : normalizeEntryObject(entry, itemLabel);
          out.push(base === 0 ? normalized : validatePatchWrite(normalized.valueTypeCode, normalized.byteOffset + base, normalized.value, itemLabel));
        }
        continue;
      }
      // No table: parse as a plain entry. normalizeEntryObject rejects a
      // valueType that contradicts a SET_* numeric `type` (that numeric is
      // an opcode to applySlotOps, so the hybrid would decode differently
      // per reader); agreeing numerics and type=5-with-valueType pass.
      out.push(normalizeEntryObject(item, itemLabel));
      continue;
    }
    if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
      // Symmetric hybrid (round-1 P2-1 residual): a bare numeric `type`
      // 1/2/3 with an explicit valueType contradicting it. applySlotOps
      // reads `type` as the SET_* opcode; the entry reading would use the
      // valueType. Reject instead of silently picking one. Agreeing pairs
      // (code == value-type code) and explicit op/opcode are unambiguous.
      // Patch-entry position is unaffected: explicit valueType precedence
      // over `type` there is the documented entry contract.
      if (item.op === undefined && item.opcode === undefined) {
        const explicitRaw = item.valueType !== undefined ? item.valueType
          : item.valueTypeCode !== undefined ? item.valueTypeCode
            : item.kind !== undefined ? item.kind : undefined;
        if (explicitRaw !== undefined) {
          const explicitCode = normalizePatchValueType(explicitRaw);
          if (explicitCode !== null && explicitCode !== code) {
            throw new Error(`${itemLabel}: ambiguous patch object: type ${code} is the SET_* opcode but explicit valueType ${String(explicitRaw)} resolves to code ${explicitCode}; remove the conflicting field`);
          }
        }
      }
      const valueType = code === SET_F32 ? PATCH_VALUE_TYPES.F32 : code === SET_U32 ? PATCH_VALUE_TYPES.U32 : PATCH_VALUE_TYPES.I32;
      const bpe = PATCH_VALUE_SPEC[valueType].alignment;
      const byteOffset = item.byteOffset !== undefined ? item.byteOffset : item.offset !== undefined ? item.offset
        : item.index !== undefined ? item.index * bpe : item.fieldIndex !== undefined ? item.fieldIndex * bpe : undefined;
      out.push(validatePatchWrite(valueType, byteOffset, item.value, itemLabel));
      continue;
    }
    if (code === SET_VISIBLE) {
      throw new Error(`${itemLabel}: SET_VISIBLE is not a statePatch table valueType; encode visibility field writes with explicit 'u16'/'u8'/'u32' patch valueType`);
    }
    if (code !== undefined) throw new Error(`${itemLabel}: unknown slot opcode ${String(code)}`);
    // 无 op/opcode 字段时按补丁表三元组对象 { slotByteOffsetInPool/byteOffset, valueType, value } 解析
    out.push(normalizeEntryObject(item, itemLabel));
  }
  return out;
}

// 规则（避免 slots.mjs opcode 1..5 与 PATCH_VALUE_TYPES 1..6 数值撞车）：
// - .ops / 裸数组中的 op 对象（带 op/opcode）或 APPLY_STATE_PATCH 元组：按 slots.mjs op 解析；
// - .patches / 裸数组中的三元组：[slotByteOffsetInPool, valueType('f32'|'u32'|... 或 PATCH_VALUE_TYPES 数值), value]，
//   或补丁对象 { byteOffset / slotByteOffsetInPool, valueType, value }。
function normalizePatchEntryOrOp(item, label) {
  if (typeof item === 'string') throw new TypeError(`${label}: patch tuple requires [slotByteOffsetInPool, valueType, value]`);
  if (!item || typeof item !== 'object') throw new TypeError(`${label}: patch entry must be an array or object`);
  if (Array.isArray(item)) {
    const isTableLike = (v) => v != null && typeof v !== 'string' && typeof v[Symbol.iterator] === 'function';
    const isPatchTableOp = item[0] === APPLY_STATE_PATCH && (isTableLike(item[1]) || isTableLike(item[2]));
    if (isPatchTableOp) return collectEntriesFromOps([item], label);
    return normalizeTupleEntry(item, label);
  }
  if (item && typeof item === 'object' && item.op === undefined && item.opcode === undefined) {
    return normalizeEntryObject(item, label);
  }
  return collectEntriesFromOps([item], label);
}

export function collectEntriesFromPatchTable(table, label = 'statePatch.patches') {
  if (table === undefined || table === null) return [];
  if (typeof table[Symbol.iterator] !== 'function') throw new TypeError(`${label}: expected iterable of patch entries`);
  const out = [];
  let index = 0;
  for (const entry of table) {
    const itemLabel = `${label}[${index}]`;
    index += 1;
    const result = normalizePatchEntryOrOp(entry, itemLabel);
    if (Array.isArray(result)) out.push(...result);
    else out.push(result);
  }
  return out;
}

export function collectStatePatchEntries(spec, label = 'statePatch') {
  if (Array.isArray(spec)) {
    const out = [];
    for (let i = 0; i < spec.length; i += 1) {
      const result = normalizePatchEntryOrOp(spec[i], `${label}[${i}]`);
      if (Array.isArray(result)) out.push(...result);
      else out.push(result);
    }
    return out;
  }
  if (!spec || typeof spec !== 'object') throw new TypeError(`${label}: statePatch must be an object or array`);
  if (spec.patches !== undefined || spec.patchTable !== undefined || spec.table !== undefined || spec.entries !== undefined) {
    const table = spec.patches !== undefined ? spec.patches : spec.patchTable !== undefined ? spec.patchTable
      : spec.table !== undefined ? spec.table : spec.entries;
    return collectEntriesFromPatchTable(table, `${label}.patches`);
  }
  return collectEntriesFromOps(spec.ops ?? [], `${label}.ops`);
}

export function writePatchEntry(writer, entry) {
  if (!entry || typeof entry !== 'object') throw new TypeError('writePatchEntry: entry must be an object { byteOffset, valueTypeCode, value }');
  // Validate before touching the writer so a bad entry never leaves a partial
  // 16B record behind (build-sections appends straight into the ops pool).
  const checked = validatePatchWrite(entry.valueTypeCode, entry.byteOffset, entry.value, 'writePatchEntry entry');
  writer.u32(checked.byteOffset).u32(checked.valueTypeCode);
  switch (entry.valueTypeCode) {
    case PATCH_VALUE_TYPES.F32:
      writer.f32(entry.value);
      writer.u32(0);
      break;
    case PATCH_VALUE_TYPES.U32:
      writer.u32(entry.value);
      writer.u32(0);
      break;
    case PATCH_VALUE_TYPES.I32:
      writer.i32(entry.value);
      writer.u32(0);
      break;
    case PATCH_VALUE_TYPES.U16:
      writer.u16(entry.value);
      writer.u16(0);
      writer.u32(0);
      break;
    case PATCH_VALUE_TYPES.I16:
      writer.u16(entry.value & 0xffff);
      writer.u16(0);
      writer.u32(0);
      break;
    case PATCH_VALUE_TYPES.U8:
      writer.u8(entry.value);
      writer.u8(0).u8(0).u8(0);
      writer.u32(0);
      break;
    default:
      throw new Error(`writePatchEntry: unsupported valueTypeCode ${entry.valueTypeCode}`);
  }
}

export function entryByteLengthForType(valueTypeCode) {
  switch (valueTypeCode) {
    case PATCH_VALUE_TYPES.F32:
    case PATCH_VALUE_TYPES.U32:
    case PATCH_VALUE_TYPES.I32:
      return 4;
    case PATCH_VALUE_TYPES.U16:
    case PATCH_VALUE_TYPES.I16:
      return 2;
    case PATCH_VALUE_TYPES.U8:
      return 1;
    default:
      throw new Error(`unsupported patch valueType ${String(valueTypeCode)}`);
  }
}

// 解码 SEC_STATE_PATCH_OPS 中 [startByteOffset, startByteOffset + entryCount*16) 的定长 entry，
// 同时校验高位保留字节全 0、valueType 合法、数值范围与非 NaN、字节偏移按类型对齐。
export function decodeAndValidatePatchEntries(opBytes, startByteOffset, entryCount, label = 'statePatch') {
  assertNonNegInt(startByteOffset, `${label} entryByteOffsetInPatchOps`);
  assertNonNegInt(entryCount, `${label} entryCount`);
  if (startByteOffset % STATE_PATCH_OP_STRIDE !== 0) {
    throw new RangeError(`${label}: entryByteOffsetInPatchOps ${startByteOffset} is not ${STATE_PATCH_OP_STRIDE}-byte aligned`);
  }
  const byteLength = entryCount * STATE_PATCH_OP_STRIDE;
  if (startByteOffset > opBytes.byteLength || byteLength > opBytes.byteLength - startByteOffset) {
    throw new RangeError(`${label}: patch ops range [${startByteOffset}, ${startByteOffset + byteLength}) out of bounds of SEC_STATE_PATCH_OPS byteLength ${opBytes.byteLength}`);
  }
  const end = startByteOffset + byteLength;
  const out = new Array(entryCount);
  let pos = startByteOffset;
  for (let i = 0; i < entryCount; i += 1, pos += STATE_PATCH_OP_STRIDE) {
    const itemLabel = `${label} entry[${i}]`;
    const slotByteOffsetInPool = readU32(opBytes, pos);
    const valueTypeCode = readU32(opBytes, pos + 4);
    const spec = PATCH_VALUE_SPEC[valueTypeCode];
    if (!spec) throw new Error(`${itemLabel}: unsupported patch valueType ${valueTypeCode} (expected 1..6)`);
    const valueByteLength = entryByteLengthForType(valueTypeCode);
    for (let k = valueByteLength; k < 8; k += 1) {
      if (opBytes[pos + 8 + k] !== 0) {
        throw new Error(`${itemLabel}: reserved high value bytes must be 0 (nonzero byte at +${8 + k})`);
      }
    }
    let value;
    if (valueTypeCode === PATCH_VALUE_TYPES.F32) value = readF32(opBytes, pos + 8);
    else if (valueTypeCode === PATCH_VALUE_TYPES.U32) value = readU32(opBytes, pos + 8);
    else if (valueTypeCode === PATCH_VALUE_TYPES.I32) value = readI32(opBytes, pos + 8);
    else if (valueTypeCode === PATCH_VALUE_TYPES.U16) value = readU16(opBytes, pos + 8);
    else if (valueTypeCode === PATCH_VALUE_TYPES.I16) {
      const raw = readU16(opBytes, pos + 8);
      value = raw >= 0x8000 ? raw - 0x10000 : raw;
    } else value = opBytes[pos + 8];

    validatePatchWrite(valueTypeCode, slotByteOffsetInPool, value, itemLabel);
    out[i] = Object.freeze([slotByteOffsetInPool, valueTypeCode, spec.isFloat ? Math.fround(value) : value]);
  }
  if (pos !== end) throw new Error(`${label}: internal decode cursor mismatch`);
  return Object.freeze(out);
}

export function buildSlotMinMaxBits(min, max, label = 'slot') {
  let extFlags = 0;
  let minBits = 0;
  let maxBits = 0;
  if (min !== undefined && min !== null) {
    if (typeof min !== 'number' || Number.isNaN(min)) throw new TypeError(`${label}: min must be a non-NaN number, got ${min}`);
    if (!Number.isFinite(min)) throw new RangeError(`${label}: min must be a finite number, got ${min}`);
    if (!Number.isFinite(Math.fround(min))) throw new RangeError(`${label}: min overflows float32 (${min})`);
    extFlags |= EXT_FLAG_HAS_MIN;
    minBits = floatBits(min);
  }
  if (max !== undefined && max !== null) {
    if (typeof max !== 'number' || Number.isNaN(max)) throw new TypeError(`${label}: max must be a non-NaN number, got ${max}`);
    if (!Number.isFinite(max)) throw new RangeError(`${label}: max must be a finite number, got ${max}`);
    if (!Number.isFinite(Math.fround(max))) throw new RangeError(`${label}: max overflows float32 (${max})`);
    extFlags |= EXT_FLAG_HAS_MAX;
    maxBits = floatBits(max);
  }
  if ((extFlags & EXT_FLAG_HAS_MIN) && (extFlags & EXT_FLAG_HAS_MAX) && min > max) {
    throw new RangeError(`${label}: min ${min} must be <= max ${max}`);
  }
  return { extFlags, minBits, maxBits };
}

const scratchView = new DataView(new ArrayBuffer(4));
function floatBits(value) {
  scratchView.setFloat32(0, value, true);
  return scratchView.getUint32(0, true);
}

export function decodeSlotMinMax(extFlags, minBits, maxBits, label = 'slot') {
  if (!Number.isInteger(extFlags) || extFlags < 0 || extFlags > 0xffffffff) {
    throw new Error(`${label}: unknown SEC_SLOT_META_EXT flags ${String(extFlags)}`);
  }
  if ((extFlags & ~3) !== 0) {
    throw new Error(`${label}: unknown SEC_SLOT_META_EXT flags 0x${extFlags.toString(16)}`);
  }
  const min = (extFlags & EXT_FLAG_HAS_MIN) !== 0 ? bitsToFloat(minBits) : null;
  const max = (extFlags & EXT_FLAG_HAS_MAX) !== 0 ? bitsToFloat(maxBits) : null;
  if (Number.isNaN(min) || Number.isNaN(max)) {
    throw new Error(`${label}: slot min/max bound decoded to NaN`);
  }
  if ((min !== null && !Number.isFinite(min)) || (max !== null && !Number.isFinite(max))) {
    throw new Error(`${label}: slot min/max bound decoded to Infinity`);
  }
  if (min !== null && max !== null && min > max) {
    throw new Error(`${label}: slot min ${min} exceeds max ${max}`);
  }
  return { min, max };
}

function bitsToFloat(bits) {
  scratchView.setUint32(0, bits >>> 0, true);
  return scratchView.getFloat32(0, true);
}

export function decodeIntrinsicWidthIsolation(slotFlags) {
  return (slotFlags & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION) !== 0;
}
