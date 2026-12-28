import { ByteWriter } from '../ir/bytes.mjs';
import {
  FORMAT_VERSION,
  buildContainer,
  buildStringsSection,
} from '../ir/container.mjs';
import {
  DIRTY_CLASS_ALL,
  DEFAULT_DIRTY_CLASS_MASK,
  DRAW_PLAN_U32_FIELDS,
  ENV_BIND_STRIDE,
  EXPECTED_SCHEMA_HASH,
  NODE_U32_FIELDS,
  SEC_DRAW_PLAN,
  SEC_ENV_BIND,
  SEC_NODES,
  SEC_SLOTS,
  SEC_SLOT_META_EXT,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STATE_META_EXT,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U8,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_TEMPLATE_EXT,
  SLOT_ALLOWED_FLAGS,
  SLOT_KIND,
  SLOT_STRIDE,
  SLOT_TARGET_TYPE,
  SLOT_U32_FIELDS,
  STATE_META_EXT_U32_FIELDS,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_DIR_U32_FIELDS,
  STATE_PATCH_OP_STRIDE,
  TARGET_TYPE_BYTES,
  TEMPLATE_EXT_U32_FIELDS,
  TEMPLATE_STRIDE,
  TEMPLATE_U32_FIELDS,
  U32_NONE,
  fnv1a32Text,
  normalizeSlotKind,
  normalizeTargetTypeCode,
} from './format.mjs';
import {
  assertU32,
  buildSlotMinMaxBits,
  collectStatePatchEntries,
  writePatchEntry,
} from './patch-codec.mjs';
import { validatePackage } from './load-template.mjs';

// Round-trip 约定（buildTemplatePackage → openTemplatePackage）：
// 1. 字符串：input.strings 原序进入 SEC_STRINGS（encodeStringPool UTF-16 池），slot.name / templateSourceId /
//    variantKey 额外 intern 追加；openTemplatePackage 通过 decodeStringPool + getString 零拷贝还原。
// 2. 默认值：每个模板的 defaultBytes { f32, u32, u16, u8 } 写入 SEC_STYLE_POOL_* 对应字节区间，模板默认块区间记录在
//    SEC_TEMPLATE_EXT 的 (byteOffset, byteLength) 字段；openTemplatePackage 用 viewF32/viewU32/viewU16/viewU8
//    加 subarray 零拷贝切回，元素数值与打包时（f32 按 IEEE-754 f32 舍入）逐元素一致。
// 3. statePatch：ops / patches 中的字段写入编码为 SEC_STATE_PATCH_OPS 16B entry（值内联 @+8，高位字节 0），
//    SEC_STATE_PATCH_DIR 记录 [entryByteOffsetInPatchOps, entryCount, dirtyClassMask, flagsAndTransitionSpec]，
//    SEC_STATE_META_EXT 记录 [stateId, 0]；装载端解码为 applySlotOps 可直接消费的 op 列表。

function toU32(value, label) {
  if (value === undefined || value === null) return 0;
  return assertU32(value, label);
}

function toTypedBlock(value, Ctor, label) {
  if (value === undefined || value === null) return new Ctor(0);
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) {
    throw new TypeError(`${label}: expected array or TypedArray`);
  }
  if (ArrayBuffer.isView(value) && !(value instanceof Ctor)) {
    const src = value;
    const out = new Ctor(src.length);
    for (let i = 0; i < src.length; i += 1) {
      const v = src[i];
      if (typeof v !== 'number' || Number.isNaN(v)) {
        throw new TypeError(`${label}[${i}]: expected non-NaN number, got ${v}`);
      }
      if (Ctor === Float32Array) {
        if (!Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
          throw new RangeError(Number.isFinite(v)
            ? `${label}[${i}]: float32 value overflows float32 (${v})`
            : `${label}[${i}]: expected finite number, got ${v}`);
        }
      } else {
        const min = 0;
        const max = Ctor === Uint32Array ? 0xffffffff : Ctor === Uint16Array ? 0xffff : 0xff;
        if (!Number.isInteger(v) || v < min || v > max) {
          throw new RangeError(`${label}[${i}]: integer out of range [${min}, ${max}], got ${v}`);
        }
      }
      out[i] = v;
    }
    return out;
  }
  const out = new Ctor(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const v = value[i];
    if (typeof v !== 'number' || Number.isNaN(v)) {
      throw new TypeError(`${label}[${i}]: expected non-NaN number, got ${v}`);
    }
    if (Ctor === Float32Array) {
      if (!Number.isFinite(v)) {
        throw new RangeError(`${label}[${i}]: expected finite number, got ${v}`);
      }
      // A finite double-range value that overflows float32 to Infinity must be
      // rejected here too: the same input through a Float32Array view is
      // already Infinity and rejected by core/def-18, so the plain-array form
      // must not silently manufacture a non-finite stored default.
      if (!Number.isFinite(Math.fround(v))) {
        throw new RangeError(`${label}[${i}]: float32 value overflows float32 (${v})`);
      }
      out[i] = v;
    } else {
      const min = 0;
      const max = Ctor === Uint32Array ? 0xffffffff : Ctor === Uint16Array ? 0xffff : 0xff;
      if (!Number.isInteger(v) || v < min || v > max) {
        throw new RangeError(`${label}[${i}]: integer out of range [${min}, ${max}], got ${v}`);
      }
      out[i] = v;
    }
  }
  return out;
}

export function packDefaultFields(defaults = {}) {
  if (!defaults || typeof defaults !== 'object') {
    throw new TypeError('packDefaultFields: expected defaults object { f32, u32, u16, u8 }');
  }
  return {
    f32: toTypedBlock(defaults.f32 !== undefined ? defaults.f32 : defaults.defaultF32, Float32Array, 'packDefaultFields.f32'),
    u32: toTypedBlock(defaults.u32 !== undefined ? defaults.u32 : defaults.defaultU32, Uint32Array, 'packDefaultFields.u32'),
    u16: toTypedBlock(defaults.u16 !== undefined ? defaults.u16 : defaults.defaultU16, Uint16Array, 'packDefaultFields.u16'),
    u8: toTypedBlock(defaults.u8 !== undefined ? defaults.u8 : defaults.defaultU8, Uint8Array, 'packDefaultFields.u8'),
  };
}

export function unpackDefaultFields(packed = {}) {
  if (!packed || typeof packed !== 'object') {
    throw new TypeError('unpackDefaultFields: expected packed defaults object { f32, u32, u16, u8 }');
  }
  const read = (v, label) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) && !ArrayBuffer.isView(v)) throw new TypeError(`${label}: expected array or TypedArray`);
    return Array.from(v);
  };
  return {
    f32: read(packed.f32 !== undefined ? packed.f32 : packed.defaultF32, 'unpackDefaultFields.f32'),
    u32: read(packed.u32 !== undefined ? packed.u32 : packed.defaultU32, 'unpackDefaultFields.u32'),
    u16: read(packed.u16 !== undefined ? packed.u16 : packed.defaultU16, 'unpackDefaultFields.u16'),
    u8: read(packed.u8 !== undefined ? packed.u8 : packed.defaultU8, 'unpackDefaultFields.u8'),
  };
}

function concatBlocks(Ctor, chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Ctor(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk instanceof Ctor ? chunk : Array.from(chunk), offset);
    offset += chunk.length;
  }
  return out;
}

function typedArrayByteView(arr) {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

function u32SectionBytes(u32Array) {
  return typedArrayByteView(u32Array);
}

function isRawContainerSectionArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => (
    item && typeof item === 'object' && (item.sectionType !== undefined || item.type !== undefined)
    && (item.bytes !== undefined || item.data !== undefined || item.payload !== undefined || typeof item.build === 'function')
  ));
}

function normalizeListInput(value, label) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.slice();
  if (value instanceof Map) {
    return Array.from(value.entries(), ([k, v]) => {
      const keyNum = typeof k === 'string' ? Number(k) : k;
      if (v && typeof v === 'object' && !Array.isArray(v) && v.stateId !== undefined) return v;
      if (v && typeof v === 'object' && !Array.isArray(v) && (v.ops !== undefined || v.patches !== undefined || v.patchTable !== undefined)) {
        return { ...v, stateId: keyNum };
      }
      return { stateId: keyNum, patches: v };
    });
  }
  if (typeof value !== 'string' && typeof value[Symbol.iterator] === 'function') return Array.from(value);
  if (typeof value === 'object') {
    return Object.entries(value).map(([k, v]) => {
      const keyNum = Number(k);
      if (v && typeof v === 'object' && !Array.isArray(v) && v.stateId !== undefined) return v;
      if (v && typeof v === 'object' && !Array.isArray(v) && (v.ops !== undefined || v.patches !== undefined || v.patchTable !== undefined)) {
        return { ...v, stateId: keyNum };
      }
      return { stateId: keyNum, patches: v };
    });
  }
  throw new TypeError(`${label}: expected array, Map, or stateId->ops object`);
}

function normalizeSlotList(value, label) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.slice();
  if (value instanceof Map) return Array.from(value.values());
  if (typeof value === 'object' && typeof value[Symbol.iterator] === 'function') return Array.from(value);
  throw new TypeError(`${label}: expected array or iterable of slots`);
}

function assertTemplateRangeInBounds(range, total, label) {
  if (range.start > total || range.count > total - range.start) {
    throw new RangeError(`${label} range [${range.start}, ${range.start + range.count}) exceeds count ${total}`);
  }
}

function normalizeSlotRecord(slot, index, internString) {
  const label = `slot[${index}]`;
  const src = typeof slot === 'string' ? { name: slot } : slot;
  if (!src || typeof src !== 'object') throw new TypeError(`${label}: slot must be an object or name string`);

  const kindRaw = src.kind !== undefined ? src.kind : src.type !== undefined ? src.type : src.slotKind;
  const kind = normalizeSlotKind(kindRaw === undefined ? SLOT_KIND.TEXT : kindRaw);
  if (kind === null) throw new Error(`${label}: unsupported slot kind/type ${String(kindRaw)} (expected 1..5 or text/image/progress/state/visibility)`);

  const explicitNameIdx = src.nameStringIdx !== undefined ? src.nameStringIdx : src.nameStrIdx;
  const nameStringIdx = explicitNameIdx !== undefined
    ? assertU32(explicitNameIdx === null ? 0 : explicitNameIdx, `${label}.nameStringIdx`)
    : internString(src.name === undefined || src.name === null ? '' : src.name);

  const targetType = normalizeTargetTypeCode(src.targetType === undefined || src.targetType === null ? 'f32' : src.targetType);
  if (targetType === null || TARGET_TYPE_BYTES[targetType] === undefined) {
    throw new Error(`${label}: unsupported targetType '${String(src.targetType)}' (expected 'f32'|'u32'|'u16'|'u8')`);
  }
  const bpe = TARGET_TYPE_BYTES[targetType];
  const rawOffset = src.byteOffset !== undefined ? src.byteOffset
    : src.fieldByteOffset !== undefined ? src.fieldByteOffset : src.fieldByteOffsetInInstanceBlock;
  const fieldByteOffset = assertU32(rawOffset === undefined || rawOffset === null ? 0 : rawOffset, `${label}.byteOffset`);
  if (fieldByteOffset % bpe !== 0) {
    throw new RangeError(`${label}.byteOffset ${fieldByteOffset} is not ${bpe}-byte aligned for targetType`);
  }

  let slotFlags = assertU32(src.slotFlags !== undefined && src.slotFlags !== null ? src.slotFlags : src.flags !== undefined && src.flags !== null ? src.flags : 0, `${label}.slotFlags`);
  if (src.intrinsicWidthIsolation !== undefined) {
    if (src.intrinsicWidthIsolation) slotFlags |= 0x01;
    else slotFlags &= ~0x01;
  }
  if ((slotFlags & ~SLOT_ALLOWED_FLAGS) !== 0) {
    throw new RangeError(`${label}.slotFlags 0x${slotFlags.toString(16)} contains unknown bits (allowed 0x${SLOT_ALLOWED_FLAGS.toString(16)})`);
  }

  const ownerNodeLocalIndex = toU32(src.ownerNodeLocalIndex, `${label}.ownerNodeLocalIndex`);
  const capacity = src.capacity === undefined || src.capacity === null ? 1 : assertU32(src.capacity, `${label}.capacity`);
  const param0 = toU32(src.param0, `${label}.param0`);
  const param1 = toU32(src.param1, `${label}.param1`);
  const param2 = toU32(src.param2, `${label}.param2`);
  const { extFlags, minBits, maxBits } = buildSlotMinMaxBits(src.min, src.max, label);

  return {
    row: [kind, ownerNodeLocalIndex, fieldByteOffset, capacity, slotFlags, param0, param1, param2],
    extRow: [nameStringIdx, targetType, extFlags, minBits, maxBits],
  };
}

function normalizeNodeRecord(node, index) {
  const label = `node[${index}]`;
  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    if (node.length !== NODE_U32_FIELDS) throw new Error(`${label}: expected ${NODE_U32_FIELDS} u32 fields`);
    return Array.from(node, (v, k) => assertU32(v, `${label}[${k}]`));
  }
  if (!node || typeof node !== 'object') throw new TypeError(`${label}: node must be an array or object`);
  return [
    node.parentLocalIndex === undefined || node.parentLocalIndex === null ? U32_NONE : assertU32(node.parentLocalIndex, `${label}.parentLocalIndex`),
    toU32(node.tagStrIdx, `${label}.tagStrIdx`),
    toU32(node.staticClassListStrIdx, `${label}.staticClassListStrIdx`),
    toU32(node.childStartIndex, `${label}.childStartIndex`),
    toU32(node.childCount, `${label}.childCount`),
    toU32(node.firstSlotLocalIdx, `${label}.firstSlotLocalIdx`),
    toU32(node.slotLocalCount, `${label}.slotLocalCount`),
    toU32(node.nodeFlags ?? node.flags, `${label}.nodeFlags`),
  ];
}

function normalizeDrawPlanRecord(item, index) {
  const label = `drawPlan[${index}]`;
  if (Array.isArray(item) || ArrayBuffer.isView(item)) {
    if (item.length !== DRAW_PLAN_U32_FIELDS) throw new Error(`${label}: expected 4 u32 fields`);
    return Array.from(item, (v, k) => assertU32(v, `${label}[${k}]`));
  }
  if (!item || typeof item !== 'object') throw new TypeError(`${label}: drawPlan entry must be array or object`);
  return [
    toU32(item.ownerSlotLocalIdx, `${label}.ownerSlotLocalIdx`),
    toU32(item.primOrTexMode, `${label}.primOrTexMode`),
    toU32(item.instanceByteOffsetInDrawPool, `${label}.instanceByteOffsetInDrawPool`),
    toU32(item.defaultParamRowOrHint, `${label}.defaultParamRowOrHint`),
  ];
}

function normalizeEnvBind(input) {
  if (input === undefined || input === null) return null;
  if (ArrayBuffer.isView(input)) {
    if (input.byteLength % ENV_BIND_STRIDE !== 0) throw new Error('envBind: byteLength must be multiple of 32');
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
    return new Uint32Array(bytes.buffer);
  }
  if (input instanceof ArrayBuffer) {
    if (input.byteLength % ENV_BIND_STRIDE !== 0) throw new Error('envBind: byteLength must be multiple of 32');
    return new Uint32Array(input.slice(0));
  }
  if (!Array.isArray(input)) throw new TypeError('envBind: expected array of 8-u32 rows');
  const rows = input.map((row, i) => {
    if (!Array.isArray(row) && !ArrayBuffer.isView(row)) throw new TypeError(`envBind[${i}]: expected 8 u32 values`);
    if (row.length !== 8) throw new Error(`envBind[${i}]: expected 8 u32 values`);
    return Array.from(row, (v, k) => assertU32(v, `envBind[${i}][${k}]`));
  });
  const out = new Uint32Array(rows.length * 8);
  rows.forEach((row, i) => out.set(row, i * 8));
  return out;
}

function readTemplateRange(t, key, byteLength, bpe, label) {
  const ranges = t.defaultRanges || t.defaultByteRanges || null;
  const r = ranges && ranges[key] !== undefined ? ranges[key] : undefined;
  let byteOffset;
  let size;
  if (Array.isArray(r)) {
    [byteOffset, size] = r;
  } else if (r && typeof r === 'object') {
    byteOffset = r.byteOffset;
    size = r.byteLength;
  } else {
    byteOffset = t[`${key}ByteOffset`];
    size = t[`${key}ByteLength`];
  }
  byteOffset = byteOffset === undefined ? 0 : assertU32(byteOffset, `${label}.${key}ByteOffset`);
  size = size === undefined ? byteLength : assertU32(size, `${label}.${key}ByteLength`);
  if (byteOffset % bpe !== 0 || size % bpe !== 0) {
    throw new RangeError(`${label}.${key} default range offset/length must be ${bpe}-byte aligned`);
  }
  if (byteOffset > byteLength || size > byteLength - byteOffset) {
    throw new RangeError(`${label}.${key} default range [${byteOffset}, ${byteOffset + size}) exceeds pool byteLength ${byteLength}`);
  }
  return [byteOffset, size];
}

export function buildTemplatePackage(input = {}, options = {}) {
  if (!input || typeof input !== 'object') throw new TypeError('buildTemplatePackage: input must be an object');

  const opts = options === null || options === undefined ? {} : options;
  if (typeof opts !== 'object') throw new TypeError('buildTemplatePackage: options must be an object');
  const validate = opts.validate !== false && input.validate !== false;
  const formatVersion = input.formatVersion === undefined ? FORMAT_VERSION : input.formatVersion;
  const containerFlags = input.flags === undefined ? 0 : input.flags;
  const schemaHash = input.schemaHash === undefined ? EXPECTED_SCHEMA_HASH : input.schemaHash;
  const engineHash = input.engineHash === undefined ? 0 : input.engineHash;
  const fontProfileHash = input.fontProfileHash === undefined ? 0 : input.fontProfileHash;

  if (isRawContainerSectionArray(input.sections)) {
    const ab = buildContainer({
      sections: input.sections,
      formatVersion,
      flags: containerFlags,
      schemaHash,
      engineHash,
      fontProfileHash,
    });
    const bytes = new Uint8Array(ab);
    if (validate) validatePackage(bytes);
    return bytes;
  }

  const logical = input.sections && typeof input.sections === 'object' && !Array.isArray(input.sections) && !ArrayBuffer.isView(input.sections)
    ? { ...input, ...input.sections }
    : input;

  const strings = [];
  const stringMap = new Map();
  if (logical.strings !== undefined && logical.strings !== null) {
    if (typeof logical.strings === 'string'
      || (!Array.isArray(logical.strings) && typeof logical.strings[Symbol.iterator] !== 'function')) {
      throw new TypeError('buildTemplatePackage: strings must be an array or iterable of strings');
    }
    for (const s of logical.strings) {
      if (typeof s !== 'string') throw new TypeError(`buildTemplatePackage: strings entry must be string, got ${typeof s}`);
      if (!stringMap.has(s)) stringMap.set(s, strings.length);
      strings.push(s);
    }
  }

  const internString = (s) => {
    if (typeof s !== 'string') throw new TypeError(`buildTemplatePackage: interned value must be string, got ${typeof s}`);
    const existing = stringMap.get(s);
    if (existing !== undefined) return existing;
    const idx = strings.length;
    strings.push(s);
    stringMap.set(s, idx);
    return idx;
  };

  const rawTemplates = logical.templates === undefined || logical.templates === null
    ? [] : normalizeListInput(logical.templates, 'templates');
  const templateCount = rawTemplates.length;

  // 槽位池（全局或按模板嵌套拼接）
  const slotTableRows = [];
  const slotExtRows = [];
  const templateSlotRanges = [];
  const hasNestedSlots = rawTemplates.some((t) => t && t.slots !== undefined && t.slots !== null);
  if (hasNestedSlots) {
    if (logical.slots !== undefined && logical.slots !== null && normalizeSlotList(logical.slots, 'slots').length > 0) {
      throw new Error('buildTemplatePackage: use either per-template slots or top-level slots, not both');
    }
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const list = normalizeSlotList(t.slots, `templates[${ti}].slots`);
      const explicitSlotCount = t.slotCount !== undefined && t.slotCount !== null
        || t.firstSlotIndex !== undefined && t.firstSlotIndex !== null
        || t.slotStart !== undefined && t.slotStart !== null;
      if (explicitSlotCount && t.slotCount !== undefined && t.slotCount !== null
        && assertU32(t.slotCount, `templates[${ti}].slotCount`) !== list.length) {
        throw new RangeError(`templates[${ti}].slotCount ${t.slotCount} does not match nested slots length ${list.length}`);
      }
      const firstSlotIndex = slotTableRows.length;
      for (const slot of list) {
        const encoded = normalizeSlotRecord(slot, slotTableRows.length, internString);
        slotTableRows.push(encoded.row);
        slotExtRows.push(encoded.extRow);
      }
      templateSlotRanges.push({ firstSlotIndex, slotCount: slotTableRows.length - firstSlotIndex });
    }
  } else {
    const globalSlots = normalizeSlotList(logical.slots, 'slots');
    const allEncoded = globalSlots.map((slot, i) => normalizeSlotRecord(slot, i, internString));
    for (const e of allEncoded) {
      slotTableRows.push(e.row);
      slotExtRows.push(e.extRow);
    }
    let cursor = 0;
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const slotCount = t.slotCount === undefined || t.slotCount === null
        ? (templateCount === 1 ? allEncoded.length : 0)
        : assertU32(t.slotCount, `templates[${ti}].slotCount`);
      const firstSlotIndex = t.firstSlotIndex !== undefined && t.firstSlotIndex !== null ? assertU32(t.firstSlotIndex, `templates[${ti}].firstSlotIndex`)
        : t.slotStart !== undefined && t.slotStart !== null ? assertU32(t.slotStart, `templates[${ti}].slotStart`) : cursor;
      assertTemplateRangeInBounds({ start: firstSlotIndex, count: slotCount }, allEncoded.length, `templates[${ti}].slot`);
      cursor = firstSlotIndex + slotCount;
      templateSlotRanges.push({ firstSlotIndex, slotCount });
    }
  }

  // statePatch 池（全局或按模板嵌套拼接）
  const stateDirRows = [];
  const stateMetaRows = [];
  const templateStateRanges = [];
  const opsWriter = new ByteWriter(Math.max(256, 64 * STATE_PATCH_OP_STRIDE));
  const hasNestedStates = rawTemplates.some((t) => t && ((t.states !== undefined && t.states !== null) || (t.statePatches !== undefined && t.statePatches !== null)));

  const appendState = (spec, index) => {
    const label = `statePatch[${index}]`;
    const norm = Array.isArray(spec) ? { patches: spec } : spec;
    if (!norm || typeof norm !== 'object') throw new TypeError(`${label}: statePatch must be an object or patch array`);
    const stateId = assertU32(norm.stateId !== undefined ? norm.stateId : norm.id !== undefined ? norm.id : index, `${label}.stateId`);
    const entries = collectStatePatchEntries(norm, label);
    const entryByteOffsetInPatchOps = opsWriter.length;
    if (entryByteOffsetInPatchOps % STATE_PATCH_OP_STRIDE !== 0) {
      throw new Error(`${label}: internal patch ops writer offset is not 16-byte aligned`);
    }
    for (const entry of entries) writePatchEntry(opsWriter, entry);
    const entryCount = entries.length;
    const dirtyClassMask = norm.dirtyClassMask === undefined ? DEFAULT_DIRTY_CLASS_MASK : assertU32(norm.dirtyClassMask, `${label}.dirtyClassMask`);
    if ((dirtyClassMask & ~DIRTY_CLASS_ALL) !== 0) {
      throw new RangeError(`${label}.dirtyClassMask 0x${dirtyClassMask.toString(16)} contains unknown bits (bit0 LAYOUT, bit1 GEOM, bit2 FIELD)`);
    }
    const flagsAndTransitionSpec = assertU32(
      norm.flagsAndTransitionSpec !== undefined ? norm.flagsAndTransitionSpec
        : norm.transitionSpecId !== undefined ? norm.transitionSpecId
          : norm.flags !== undefined ? norm.flags : 0,
      `${label}.flagsAndTransitionSpec`,
    );
    stateDirRows.push([entryByteOffsetInPatchOps, entryCount, dirtyClassMask, flagsAndTransitionSpec]);
    stateMetaRows.push([stateId, 0]);
  };

  if (hasNestedStates) {
    const globalNested = logical.statePatches !== undefined && logical.statePatches !== null
      ? normalizeListInput(logical.statePatches, 'statePatches')
      : logical.states !== undefined && logical.states !== null
        ? normalizeListInput(logical.states, 'statePatches') : [];
    if (globalNested.length > 0) {
      throw new Error('buildTemplatePackage: use either per-template states/statePatches or top-level states/statePatches, not both');
    }
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const list = t.statePatches !== undefined && t.statePatches !== null ? normalizeListInput(t.statePatches, `templates[${ti}].statePatches`)
        : t.states !== undefined && t.states !== null ? normalizeListInput(t.states, `templates[${ti}].states`) : [];
      const explicitStateCount = t.statePatchCount !== undefined && t.statePatchCount !== null
        ? assertU32(t.statePatchCount, `templates[${ti}].statePatchCount`)
        : t.stateCount !== undefined && t.stateCount !== null
          ? assertU32(t.stateCount, `templates[${ti}].stateCount`) : undefined;
      if (explicitStateCount !== undefined && explicitStateCount !== list.length) {
        throw new RangeError(`templates[${ti}] statePatchCount ${explicitStateCount} does not match nested states length ${list.length}`);
      }
      const statePatchStart = stateDirRows.length;
      for (const s of list) appendState(s, stateDirRows.length);
      templateStateRanges.push({ statePatchStart, statePatchCount: stateDirRows.length - statePatchStart });
    }
  } else {
    const globalStates = normalizeListInput(logical.statePatches !== undefined && logical.statePatches !== null ? logical.statePatches : logical.states, 'statePatches');
    for (const s of globalStates) appendState(s, stateDirRows.length);
    let cursor = 0;
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const statePatchCount = t.statePatchCount !== undefined && t.statePatchCount !== null ? assertU32(t.statePatchCount, `templates[${ti}].statePatchCount`)
        : t.stateCount !== undefined && t.stateCount !== null ? assertU32(t.stateCount, `templates[${ti}].stateCount`)
          : (templateCount === 1 ? globalStates.length : 0);
      const statePatchStart = t.statePatchStart !== undefined && t.statePatchStart !== null ? assertU32(t.statePatchStart, `templates[${ti}].statePatchStart`) : cursor;
      assertTemplateRangeInBounds({ start: statePatchStart, count: statePatchCount }, globalStates.length, `templates[${ti}].statePatch`);
      cursor = statePatchStart + statePatchCount;
      templateStateRanges.push({ statePatchStart, statePatchCount });
    }
  }

  // 默认实例字段池
  const hasPerTemplateDefaults = rawTemplates.some((t) => t && (t.defaultBytes !== undefined || t.defaults !== undefined));
  let poolF32;
  let poolU32;
  let poolU16;
  let poolU8;
  const defaultByteRanges = [];

  if (hasPerTemplateDefaults) {
    if (logical.defaultF32 !== undefined || logical.defaultU32 !== undefined
      || logical.defaultU16 !== undefined || logical.defaultU8 !== undefined || logical.defaults !== undefined) {
      throw new Error('buildTemplatePackage: use either per-template defaultBytes/defaults or top-level defaultF32/defaultU32/defaultU16/defaultU8 pools, not both');
    }
    const chunks = { f32: [], u32: [], u16: [], u8: [] };
    let offF32 = 0;
    let offU32 = 0;
    let offU16 = 0;
    let offU8 = 0;
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const packed = packDefaultFields(t.defaultBytes !== undefined ? t.defaultBytes : (t.defaults || {}));
      const f32Len = packed.f32.byteLength;
      const u32Len = packed.u32.byteLength;
      const u16Len = packed.u16.byteLength;
      const u8Len = packed.u8.byteLength;
      chunks.f32.push(packed.f32);
      chunks.u32.push(packed.u32);
      chunks.u16.push(packed.u16);
      chunks.u8.push(packed.u8);
      defaultByteRanges.push({
        f32: [offF32, f32Len], u32: [offU32, u32Len], u16: [offU16, u16Len], u8: [offU8, u8Len],
      });
      offF32 += f32Len;
      offU32 += u32Len;
      offU16 += u16Len;
      offU8 += u8Len;
    }
    poolF32 = concatBlocks(Float32Array, chunks.f32);
    poolU32 = concatBlocks(Uint32Array, chunks.u32);
    poolU16 = concatBlocks(Uint16Array, chunks.u16);
    poolU8 = concatBlocks(Uint8Array, chunks.u8);
  } else {
    const topDefaults = packDefaultFields({
      f32: logical.defaultF32 !== undefined ? logical.defaultF32 : logical.defaults?.f32,
      u32: logical.defaultU32 !== undefined ? logical.defaultU32 : logical.defaults?.u32,
      u16: logical.defaultU16 !== undefined ? logical.defaultU16 : logical.defaults?.u16,
      u8: logical.defaultU8 !== undefined ? logical.defaultU8 : logical.defaults?.u8,
    });
    poolF32 = topDefaults.f32;
    poolU32 = topDefaults.u32;
    poolU16 = topDefaults.u16;
    poolU8 = topDefaults.u8;
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const label = `templates[${ti}]`;
      defaultByteRanges.push({
        f32: readTemplateRange(t, 'f32', poolF32.byteLength, 4, label),
        u32: readTemplateRange(t, 'u32', poolU32.byteLength, 4, label),
        u16: readTemplateRange(t, 'u16', poolU16.byteLength, 2, label),
        u8: readTemplateRange(t, 'u8', poolU8.byteLength, 1, label),
      });
    }
  }

  // 可选 SEC_NODES（全局或按模板 t.nodes 展平）
  let nodesU32 = null;
  const templateNodeRanges = [];
  if (logical.nodes !== undefined && logical.nodes !== null) {
    if (rawTemplates.some((t) => t && t.nodes !== undefined && t.nodes !== null)) {
      throw new Error('buildTemplatePackage: use either per-template nodes or top-level nodes, not both');
    }
    const nodeList = normalizeListInput(logical.nodes, 'nodes');
    nodesU32 = new Uint32Array(nodeList.length * NODE_U32_FIELDS);
    nodeList.forEach((node, i) => nodesU32.set(normalizeNodeRecord(node, i), i * NODE_U32_FIELDS));
    let cursor = 0;
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      const nodeCount = t.nodeCount !== undefined && t.nodeCount !== null ? assertU32(t.nodeCount, `templates[${ti}].nodeCount`)
        : templateCount === 1 ? nodeList.length : 0;
      const firstNodeIndex = t.firstNodeIndex !== undefined && t.firstNodeIndex !== null ? assertU32(t.firstNodeIndex, `templates[${ti}].firstNodeIndex`) : cursor;
      assertTemplateRangeInBounds({ start: firstNodeIndex, count: nodeCount }, nodeList.length, `templates[${ti}].node`);
      cursor = firstNodeIndex + nodeCount;
      templateNodeRanges.push({ firstNodeIndex, nodeCount });
    }
  } else if (rawTemplates.some((t) => t && (Array.isArray(t.nodes) || t.nodes instanceof Set || (t.nodes && typeof t.nodes === 'object' && typeof t.nodes[Symbol.iterator] === 'function' && typeof t.nodes !== 'string')))) {
    const nodeList = [];
    for (let ti = 0; ti < templateCount; ti += 1) {
      const t = rawTemplates[ti] || {};
      let list = [];
      if (t.nodes !== undefined && t.nodes !== null) {
        if (Array.isArray(t.nodes)) list = t.nodes;
        else if (typeof t.nodes === 'object' && typeof t.nodes[Symbol.iterator] === 'function') list = Array.from(t.nodes);
        else throw new TypeError(`templates[${ti}].nodes: expected array or iterable of nodes`);
      }
      const explicitNodeCount = t.nodeCount !== undefined && t.nodeCount !== null
        ? assertU32(t.nodeCount, `templates[${ti}].nodeCount`) : undefined;
      if (explicitNodeCount !== undefined && explicitNodeCount !== list.length) {
        throw new RangeError(`templates[${ti}].nodeCount ${explicitNodeCount} does not match nested nodes length ${list.length}`);
      }
      const firstNodeIndex = nodeList.length;
      nodeList.push(...list);
      templateNodeRanges.push({ firstNodeIndex, nodeCount: nodeList.length - firstNodeIndex });
    }
    nodesU32 = new Uint32Array(nodeList.length * NODE_U32_FIELDS);
    nodeList.forEach((node, i) => nodesU32.set(normalizeNodeRecord(node, i), i * NODE_U32_FIELDS));
  } else if (rawTemplates.some((t) => t && t.nodes !== undefined && t.nodes !== null)) {
    throw new TypeError('buildTemplatePackage: per-template nodes must be an array or iterable of nodes');
  }

  const templateU32 = new Uint32Array(templateCount * TEMPLATE_U32_FIELDS);
  const templateExtU32 = new Uint32Array(templateCount * TEMPLATE_EXT_U32_FIELDS);
  const seenTemplateIdsForBuild = new Map();
  const seenTemplateKeysForBuild = new Set();
  let nodeCursor = 0;

  for (let ti = 0; ti < templateCount; ti += 1) {
    const t = rawTemplates[ti];
    if (!t || typeof t !== 'object' || Array.isArray(t) || ArrayBuffer.isView(t)) throw new TypeError(`templates[${ti}]: template must be an object`);
    const label = `templates[${ti}]`;

    const explicitTemplateId = t.templateId;
    const templateIdIsDefault = explicitTemplateId === undefined || explicitTemplateId === null;
    const templateId = typeof explicitTemplateId === 'string' ? internString(explicitTemplateId)
      : templateIdIsDefault ? ti : assertU32(explicitTemplateId, `${label}.templateId`);

    const templateSourceStrIdx = t.templateSourceStrIdx !== undefined && t.templateSourceStrIdx !== null ? assertU32(t.templateSourceStrIdx, `${label}.templateSourceStrIdx`)
      : t.templateSourceId !== undefined && t.templateSourceId !== null ? internString(t.templateSourceId) : internString('');
    const variantKeyStrIdx = t.variantKeyStrIdx !== undefined && t.variantKeyStrIdx !== null ? assertU32(t.variantKeyStrIdx, `${label}.variantKeyStrIdx`)
      : typeof t.variantKey === 'string' ? internString(t.variantKey)
        : t.variantKey !== undefined && t.variantKey !== null && typeof t.variantKey === 'number' ? assertU32(t.variantKey, `${label}.variantKeyStrIdx`) : U32_NONE;
    const variantOfTemplateId = t.variantOfTemplateId !== undefined && t.variantOfTemplateId !== null ? assertU32(t.variantOfTemplateId, `${label}.variantOfTemplateId`)
      : t.variantOf !== undefined && t.variantOf !== null ? assertU32(t.variantOf, `${label}.variantOf`) : U32_NONE;
    if (variantOfTemplateId !== U32_NONE && variantOfTemplateId >= templateCount) {
      throw new RangeError(`${label}.variantOfTemplateId ${variantOfTemplateId} out of range [0, ${templateCount})`);
    }
    if (t.variantKey !== undefined && t.variantKey !== null && typeof t.variantKey !== 'string' && typeof t.variantKey !== 'number'
      && !(t.variantKeyStrIdx !== undefined && t.variantKeyStrIdx !== null)) {
      throw new TypeError(`${label}.variantKey: expected string or number, got ${typeof t.variantKey}`);
    }
    const isVariantRow = variantKeyStrIdx !== U32_NONE || variantOfTemplateId !== U32_NONE;

    if (validate) {
      if (templateSourceStrIdx >= strings.length) {
        throw new RangeError(`${label}.templateSourceStrIdx ${templateSourceStrIdx} out of range [0, ${strings.length})`);
      }
      if (variantKeyStrIdx !== U32_NONE && variantKeyStrIdx >= strings.length) {
        throw new RangeError(`${label}.variantKeyStrIdx ${variantKeyStrIdx} out of range [0, ${strings.length})`);
      }
    }

    let templateKeyU32;
    let templateKeyIsDefault = false;
    if (t.templateKeyU32 !== undefined && t.templateKeyU32 !== null) {
      templateKeyU32 = assertU32(t.templateKeyU32, `${label}.templateKeyU32`);
    } else if (typeof t.templateKey === 'number') {
      templateKeyU32 = assertU32(t.templateKey, `${label}.templateKeyU32`);
    } else if (typeof t.templateKey === 'string') {
      templateKeyU32 = assertU32(fnv1a32Text(t.templateKey), `${label}.templateKeyU32`);
    } else if (t.templateKey !== undefined && t.templateKey !== null) {
      templateKeyU32 = assertU32(t.templateKey, `${label}.templateKeyU32`);
    } else if (isVariantRow) {
      templateKeyU32 = assertU32(fnv1a32Text(`${templateId}#${variantKeyStrIdx === U32_NONE ? '' : variantKeyStrIdx}#${variantOfTemplateId === U32_NONE ? '' : variantOfTemplateId}:${ti}`), `${label}.templateKeyU32`);
      templateKeyIsDefault = true;
    } else {
      templateKeyU32 = templateId;
      templateKeyIsDefault = true;
    }

    const identityKey = `${templateId}#${variantKeyStrIdx}#${variantOfTemplateId}`;
    if (seenTemplateIdsForBuild.has(identityKey)) {
      const origin = templateIdIsDefault
        ? `templates[${ti}] omits templateId (defaults to ${templateId}, its row index) and collides with templates[${seenTemplateIdsForBuild.get(identityKey)}] on (templateId, variantKey, variantOf); give templates[${ti}] an explicit templateId`
        : `templates[${ti}] has the same (templateId, variantKey, variantOf) identity as templates[${seenTemplateIdsForBuild.get(identityKey)}]`;
      throw new Error(`buildTemplatePackage: duplicate templateId ${templateId} (${origin})`);
    }
    seenTemplateIdsForBuild.set(identityKey, ti);
    if (seenTemplateKeysForBuild.has(templateKeyU32) && (validate || !templateKeyIsDefault)) {
      const origin = templateKeyIsDefault
        ? `templates[${ti}] default templateKeyU32 ${templateKeyU32} collides with an earlier template; give templates[${ti}] an explicit templateKeyU32`
        : `templates[${ti}] collides with an earlier template`;
      throw new Error(`buildTemplatePackage: duplicate templateKeyU32 ${templateKeyU32} (${origin})`);
    }
    seenTemplateKeysForBuild.add(templateKeyU32);

    let nodeCount;
    let firstNodeIndex;
    if (templateNodeRanges[ti]) {
      nodeCount = templateNodeRanges[ti].nodeCount;
      firstNodeIndex = templateNodeRanges[ti].firstNodeIndex;
    } else {
      nodeCount = t.nodeCount !== undefined && t.nodeCount !== null ? assertU32(t.nodeCount, `${label}.nodeCount`) : 0;
      firstNodeIndex = t.firstNodeIndex !== undefined && t.firstNodeIndex !== null ? assertU32(t.firstNodeIndex, `${label}.firstNodeIndex`)
        : t.nodeStart !== undefined && t.nodeStart !== null ? assertU32(t.nodeStart, `${label}.nodeStart`) : nodeCursor;
      nodeCursor = firstNodeIndex + nodeCount;
    }

    const { firstSlotIndex, slotCount } = templateSlotRanges[ti];
    const { statePatchStart, statePatchCount } = templateStateRanges[ti];
    const flags = toU32(t.flags, `${label}.flags`);

    templateU32.set([
      templateSourceStrIdx,
      variantKeyStrIdx,
      variantOfTemplateId,
      nodeCount,
      firstNodeIndex,
      slotCount,
      firstSlotIndex,
      flags,
    ], ti * TEMPLATE_U32_FIELDS);

    const ranges = defaultByteRanges[ti];
    templateExtU32.set([
      templateKeyU32,
      templateId,
      statePatchStart,
      statePatchCount,
      ranges.f32[0], ranges.f32[1],
      ranges.u32[0], ranges.u32[1],
      ranges.u16[0], ranges.u16[1],
      ranges.u8[0], ranges.u8[1],
    ], ti * TEMPLATE_EXT_U32_FIELDS);
  }

  const slotU32 = new Uint32Array(slotTableRows.length * SLOT_U32_FIELDS);
  slotTableRows.forEach((row, i) => slotU32.set(row, i * SLOT_U32_FIELDS));
  const slotExtU32 = new Uint32Array(slotExtRows.length * 5);
  slotExtRows.forEach((row, i) => slotExtU32.set(row, i * 5));

  const stateDirU32 = new Uint32Array(stateDirRows.length * STATE_PATCH_DIR_U32_FIELDS);
  stateDirRows.forEach((row, i) => stateDirU32.set(row, i * STATE_PATCH_DIR_U32_FIELDS));
  const stateMetaU32 = new Uint32Array(stateMetaRows.length * STATE_META_EXT_U32_FIELDS);
  stateMetaRows.forEach((row, i) => stateMetaU32.set(row, i * STATE_META_EXT_U32_FIELDS));

  const opsBytes = opsWriter.toUint8Array();
  const totalEntries = opsBytes.byteLength / STATE_PATCH_OP_STRIDE;
  const sections = [
    buildStringsSection(strings, SEC_STRINGS, 0),
    { sectionType: SEC_TEMPLATES, flags: 0, elementStride: TEMPLATE_STRIDE, elementCount: templateCount, bytes: u32SectionBytes(templateU32) },
    { sectionType: SEC_SLOTS, flags: 0, elementStride: SLOT_STRIDE, elementCount: slotTableRows.length, bytes: u32SectionBytes(slotU32) },
    { sectionType: SEC_STATE_PATCH_DIR, flags: 0, elementStride: STATE_PATCH_DIR_STRIDE, elementCount: stateDirRows.length, bytes: u32SectionBytes(stateDirU32) },
    { sectionType: SEC_STATE_PATCH_OPS, flags: 0, elementStride: STATE_PATCH_OP_STRIDE, elementCount: totalEntries, bytes: opsBytes },
    { sectionType: SEC_STYLE_POOL_F32, flags: 0, elementStride: 4, elementCount: poolF32.length, bytes: typedArrayByteView(poolF32) },
    { sectionType: SEC_STYLE_POOL_U32, flags: 0, elementStride: 4, elementCount: poolU32.length, bytes: typedArrayByteView(poolU32) },
    { sectionType: SEC_STYLE_POOL_U16, flags: 0, elementStride: 2, elementCount: poolU16.length, bytes: typedArrayByteView(poolU16) },
    { sectionType: SEC_STYLE_POOL_U8, flags: 0, elementStride: 1, elementCount: poolU8.byteLength, bytes: poolU8 },
    { sectionType: SEC_TEMPLATE_EXT, flags: 0, elementStride: 48, elementCount: templateCount, bytes: u32SectionBytes(templateExtU32) },
    { sectionType: SEC_SLOT_META_EXT, flags: 0, elementStride: 20, elementCount: slotTableRows.length, bytes: u32SectionBytes(slotExtU32) },
    { sectionType: SEC_STATE_META_EXT, flags: 0, elementStride: 8, elementCount: stateDirRows.length, bytes: u32SectionBytes(stateMetaU32) },
  ];

  if (nodesU32 !== null) {
    sections.push({ sectionType: SEC_NODES, flags: 0, elementStride: 32, elementCount: nodesU32.length / NODE_U32_FIELDS, bytes: u32SectionBytes(nodesU32) });
  }
  if (logical.drawPlan !== undefined || logical.drawCommands !== undefined) {
    const list = normalizeListInput(logical.drawPlan !== undefined ? logical.drawPlan : logical.drawCommands, 'drawPlan');
    const drawU32 = new Uint32Array(list.length * DRAW_PLAN_U32_FIELDS);
    list.forEach((item, i) => drawU32.set(normalizeDrawPlanRecord(item, i), i * DRAW_PLAN_U32_FIELDS));
    sections.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 16, elementCount: list.length, bytes: u32SectionBytes(drawU32) });
  }
  const envBindU32 = normalizeEnvBind(logical.envBind);
  if (envBindU32 !== null) {
    sections.push({ sectionType: SEC_ENV_BIND, flags: 0, elementStride: ENV_BIND_STRIDE, elementCount: envBindU32.length / 8, bytes: u32SectionBytes(envBindU32) });
  }

  sections.sort((a, b) => a.sectionType - b.sectionType);

  const ab = buildContainer({
    sections,
    formatVersion,
    flags: envBindU32 !== null ? (containerFlags | 0x01) >>> 0 : containerFlags,
    schemaHash,
    engineHash,
    fontProfileHash,
  });
  const bytes = new Uint8Array(ab);
  if (validate) validatePackage(bytes);
  return bytes;
}
