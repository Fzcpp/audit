import {
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
} from '../ir/slots.mjs';

// AIR1 模板包字节级规范（SPEC_VERSION = 1）
//
// 容器层完全复用 ../ir/container.mjs：MAGIC='AIR1'、28 字节固定头、20 字节目录项
// [sectionType u16, flags u16, elementStride u32, elementCount u32, byteOffset u32, byteLength u32]，
// 所有 section byteOffset 4 字节对齐，全部整数/浮点按小端（LE）编码，文件内不含任何可执行代码。
// 下列 sectionType 0x0001..0x0013 与 audit/docs/02-IR-SPEC-AND-SLOTS.md §8.4 分配表严格一致；
// 0x0014/0x0015 与 0x0020..0x0022 为模板运行时加载器专用扩展区段（不与文档已分配编号冲突）。

export const SPEC_VERSION = 1;
export const U32_NONE = 0xffffffff;

export const SEC_ENV_BIND = 0x0001;
export const SEC_STRINGS = 0x0002;
export const SEC_TEMPLATES = 0x0003;
export const SEC_NODES = 0x0004;
export const SEC_SLOTS = 0x0005;
export const SEC_DRAW_PLAN = 0x0006;
export const SEC_STATE_PATCH_DIR = 0x0007;
export const SEC_STATE_PATCH_OPS = 0x0008;
export const SEC_STATE_PATCH_VALUES = 0x0009;
export const SEC_VAR_INDEX_DIR = 0x000a;
export const SEC_VAR_INDEX_FANOUT = 0x000b;
export const SEC_PROP_MAP = 0x000c;
export const SEC_MEDIA_VARIANTS = 0x000d;
export const SEC_MEDIA_VARIANT_ITEMS = 0x000e;
export const SEC_STYLE_POOL_F32 = 0x000f;
export const SEC_STYLE_POOL_U32 = 0x0010;
export const SEC_LK2_TEMPLATES = 0x0011;
export const SEC_LK2_FRAME_DIR = 0x0012;
export const SEC_LK2_VARINT5_SLOTS = 0x0013;

// 扩展区段：U16/U8 实例字段默认池（docs/02 已分配 U32 0x0010，F32 0x000F）
export const SEC_STYLE_POOL_U16 = 0x0014;
export const SEC_STYLE_POOL_U8 = 0x0015;

// 扩展区段：补齐冻结 32B 模板/槽位/16B 补丁目录未包含但运行时契约需要的字段
export const SEC_TEMPLATE_EXT = 0x0020;
export const SEC_SLOT_META_EXT = 0x0021;
export const SEC_STATE_META_EXT = 0x0022;

// SECTION_* 与 SEC_* 同值双命名导出
export const SECTION_ENV_BIND = SEC_ENV_BIND;
export const SECTION_STRINGS = SEC_STRINGS;
export const SECTION_TEMPLATES = SEC_TEMPLATES;
export const SECTION_NODES = SEC_NODES;
export const SECTION_SLOTS = SEC_SLOTS;
export const SECTION_DRAW_PLAN = SEC_DRAW_PLAN;
export const SECTION_DRAW_PLAN_META = SEC_DRAW_PLAN;
export const SECTION_STATE_PATCH_DIR = SEC_STATE_PATCH_DIR;
export const SECTION_STATE_PATCHES = SEC_STATE_PATCH_DIR;
export const SECTION_STATE_PATCH_OPS = SEC_STATE_PATCH_OPS;
export const SECTION_STATE_PATCH_VALUES = SEC_STATE_PATCH_VALUES;
export const SECTION_VAR_INDEX_DIR = SEC_VAR_INDEX_DIR;
export const SECTION_VAR_INDEX_FANOUT = SEC_VAR_INDEX_FANOUT;
export const SECTION_PROP_MAP = SEC_PROP_MAP;
export const SECTION_MEDIA_VARIANTS = SEC_MEDIA_VARIANTS;
export const SECTION_MEDIA_VARIANT_ITEMS = SEC_MEDIA_VARIANT_ITEMS;
export const SECTION_LK2_TEMPLATES = SEC_LK2_TEMPLATES;
export const SECTION_LK2_FRAME_DIR = SEC_LK2_FRAME_DIR;
export const SECTION_LK2_VARINT5_SLOTS = SEC_LK2_VARINT5_SLOTS;
export const SECTION_STYLE_POOL_F32 = SEC_STYLE_POOL_F32;
export const SECTION_STYLE_POOL_U32 = SEC_STYLE_POOL_U32;
export const SECTION_STYLE_POOL_U16 = SEC_STYLE_POOL_U16;
export const SECTION_STYLE_POOL_U8 = SEC_STYLE_POOL_U8;
export const SECTION_INSTANCES_F32 = SEC_STYLE_POOL_F32;
export const SECTION_INSTANCES_U32 = SEC_STYLE_POOL_U32;
export const SECTION_INSTANCES_U16 = SEC_STYLE_POOL_U16;
export const SECTION_INSTANCES_U8 = SEC_STYLE_POOL_U8;
export const SECTION_TEMPLATE_EXT = SEC_TEMPLATE_EXT;
export const SECTION_SLOT_META_EXT = SEC_SLOT_META_EXT;
export const SECTION_STATE_META_EXT = SEC_STATE_META_EXT;

export const SECTION_TYPES = Object.freeze({
  SEC_ENV_BIND,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_NODES,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STATE_PATCH_VALUES,
  SEC_VAR_INDEX_DIR,
  SEC_VAR_INDEX_FANOUT,
  SEC_PROP_MAP,
  SEC_MEDIA_VARIANTS,
  SEC_MEDIA_VARIANT_ITEMS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_LK2_TEMPLATES,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_VARINT5_SLOTS,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
});

// 固定记录步长（字节）
// SEC_TEMPLATES (0x0003)：elementStride = 32（8×u32），viewU32 扁平索引 i*8+k：
//   [templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId(U32_NONE=无), nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]
// SEC_NODES (0x0004，可选)：elementStride = 32（8×u32）：
//   [parentLocalIndex, tagStrIdx, staticClassListStrIdx, childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags]
// SEC_SLOTS (0x0005)：elementStride = 32（8×u32）：
//   [slotKind(1 text,2 image,3 progress,4 state,5 visibility), ownerNodeLocalIndex, fieldByteOffsetInInstanceBlock, capacity, slotFlags(bit0=INTRINSIC_WIDTH_ISOLATION), param0, param1, param2]
// SEC_DRAW_PLAN (0x0006，可选)：elementStride = 16（4×u32）：
//   [ownerSlotLocalIdx, primOrTexMode, instanceByteOffsetInDrawPool, defaultParamRowOrHint]
// SEC_STATE_PATCH_DIR (0x0007)：elementStride = 16（4×u32）：
//   [entryByteOffsetInPatchOps(相对 SEC_STATE_PATCH_OPS 起始字节偏移), entryCount(16B entry 条数), dirtyClassMask(bit0=L/bit1=G/bit2=F), flagsAndTransitionSpec]
// SEC_STATE_PATCH_OPS (0x0008)：elementStride = 16（每条 16 字节 = 4 个 u32 槽）：
//   @0 u32 slotByteOffsetInPool（相对实例字段块起点的目标字节偏移，非 NaN/越界值）
//   @4 u32 valueType（PATCH_VALUE_TYPES：1 F32 / 2 U32 / 3 I32 / 4 U16 / 5 U8 / 6 I16）
//   @8 8 字节内联值槽：F32=f32le@8；U32=u32le@8；I32=i32le@8；U16=u16le@8；U8=u8@8；I16=i16le@8。
//       除该值自身小端字节外的值槽高位字节与 @12..15 全部填 0（不使用间接值池）。
// SEC_STYLE_POOL_F32 (0x000F)：elementStride = 4，viewF32 零拷贝默认 f32 池
// SEC_STYLE_POOL_U32 (0x0010)：elementStride = 4，viewU32 零拷贝默认 u32 池
// SEC_STYLE_POOL_U16 (0x0014)：elementStride = 2，viewU16 零拷贝默认 u16 池
// SEC_STYLE_POOL_U8  (0x0015)：elementStride = 1，viewU8 零拷贝默认 u8 池
// SEC_TEMPLATE_EXT (0x0020，与 SEC_TEMPLATES 1:1 同序)：elementStride = 48（12×u32）：
//   [templateKeyU32, templateId, statePatchStart, statePatchCount,
//    f32ByteOffset, f32ByteLength, u32ByteOffset, u32ByteLength,
//    u16ByteOffset, u16ByteLength, u8ByteOffset, u8ByteLength]
//   其中 8 个 ByteOffset/ByteLength 均相对各自 SEC_STYLE_POOL_* section 字节区起点。
// SEC_SLOT_META_EXT (0x0021，与 SEC_SLOTS 1:1 同序)：elementStride = 20（5×u32）：
//   [nameStrIdx, targetTypeEnum, extFlags(bit0=HAS_MIN,bit1=HAS_MAX), minBits(f32 位型), maxBits(f32 位型)]
//   targetTypeEnum 复用 PATCH_VALUE_TYPES 编码：1='f32'、2='u32'、4='u16'、5='u8'。
// SEC_STATE_META_EXT (0x0022，与 SEC_STATE_PATCH_DIR 1:1 同序)：elementStride = 8（2×u32）：
//   [stateId, reserved0(恒 0)]
// SEC_STRINGS (0x0002)：elementStride = 0，elementCount = stringCount，
//   内容为 ../ir/container.mjs 的 encodeStringPool 格式（12B 池头 + (N+1)×u32 offsets + M×u16 UTF-16 码元），
//   运行时用 decodeStringPool(container.viewU8(sec.index)) 零拷贝得到 { offsets, units }，getString(pool, idx) 读取字符串。

export const TEMPLATE_STRIDE = 32;
export const TEMPLATE_U32_FIELDS = 8;
export const NODE_STRIDE = 32;
export const NODE_U32_FIELDS = 8;
export const SLOT_STRIDE = 32;
export const SLOT_U32_FIELDS = 8;
export const DRAW_PLAN_STRIDE = 16;
export const DRAW_PLAN_U32_FIELDS = 4;
export const STATE_PATCH_DIR_STRIDE = 16;
export const STATE_PATCH_DIR_U32_FIELDS = 4;
export const STATE_PATCH_STRIDE = STATE_PATCH_DIR_STRIDE;
export const STATE_PATCH_OP_STRIDE = 16;
export const ENV_BIND_STRIDE = 32;
export const TEMPLATE_EXT_STRIDE = 48;
export const TEMPLATE_EXT_U32_FIELDS = 12;
export const SLOT_META_EXT_STRIDE = 20;
export const SLOT_META_EXT_U32_FIELDS = 5;
export const STATE_META_EXT_STRIDE = 8;
export const STATE_META_EXT_U32_FIELDS = 2;

export const TEMPLATE_FIELDS = Object.freeze({
  templateSourceStrIdx: 0,
  variantKeyStrIdx: 4,
  variantOfTemplateId: 8,
  nodeCount: 12,
  firstNodeIndex: 16,
  slotCount: 20,
  firstSlotIndex: 24,
  flags: 28,
});

export const SLOT_FIELDS = Object.freeze({
  slotKind: 0,
  ownerNodeLocalIndex: 4,
  fieldByteOffsetInInstanceBlock: 8,
  capacity: 12,
  slotFlags: 16,
  param0: 20,
  param1: 24,
  param2: 28,
});

export const STATE_PATCH_DIR_FIELDS = Object.freeze({
  entryByteOffsetInPatchOps: 0,
  entryCount: 4,
  dirtyClassMask: 8,
  flagsAndTransitionSpec: 12,
});

export const STATE_PATCH_OP_FIELDS = Object.freeze({
  slotByteOffsetInPool: 0,
  valueType: 4,
  value: 8,
  reserved: 12,
});

export const TEMPLATE_EXT_FIELDS = Object.freeze({
  templateKeyU32: 0,
  templateId: 4,
  statePatchStart: 8,
  statePatchCount: 12,
  f32ByteOffset: 16,
  f32ByteLength: 20,
  u32ByteOffset: 24,
  u32ByteLength: 28,
  u16ByteOffset: 32,
  u16ByteLength: 36,
  u8ByteOffset: 40,
  u8ByteLength: 44,
});

export const SLOT_META_EXT_FIELDS = Object.freeze({
  nameStrIdx: 0,
  targetTypeEnum: 4,
  extFlags: 8,
  minBits: 12,
  maxBits: 16,
});

export const STATE_META_EXT_FIELDS = Object.freeze({
  stateId: 0,
  reserved: 4,
});

export const SLOT_KIND = Object.freeze({
  TEXT: 1,
  IMAGE: 2,
  PROGRESS: 3,
  STATE: 4,
  VISIBILITY: 5,
});

export const SLOT_KIND_NAMES = Object.freeze({
  1: 'text',
  2: 'image',
  3: 'progress',
  4: 'state',
  5: 'visibility',
});

export const SLOT_KIND_BY_NAME = Object.freeze({
  text: 1,
  image: 2,
  progress: 3,
  state: 4,
  visibility: 5,
});

export const SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION = 0x01;
export const SLOT_FLAG_IS_OUT_OF_FLOW = 0x02;
export const SLOT_FLAG_HAS_TRANSITION = 0x04;
export const SLOT_FLAG_IS_PSEUDO_SLOT = 0x08;
export const SLOT_ALLOWED_FLAGS = 0x0f;

export const SLOT_FLAGS = Object.freeze({
  INTRINSIC_WIDTH_ISOLATION: SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION,
  IS_OUT_OF_FLOW: SLOT_FLAG_IS_OUT_OF_FLOW,
  HAS_TRANSITION: SLOT_FLAG_HAS_TRANSITION,
  IS_PSEUDO_SLOT: SLOT_FLAG_IS_PSEUDO_SLOT,
});

export const EXT_FLAG_HAS_MIN = 0x01;
export const EXT_FLAG_HAS_MAX = 0x02;
export const SLOT_EXT_ALLOWED_FLAGS = EXT_FLAG_HAS_MIN | EXT_FLAG_HAS_MAX;

export const SLOT_TARGET_TYPE = Object.freeze({
  f32: PATCH_VALUE_TYPES.F32,
  u32: PATCH_VALUE_TYPES.U32,
  u16: PATCH_VALUE_TYPES.U16,
  u8: PATCH_VALUE_TYPES.U8,
});

export const TARGET_TYPE = SLOT_TARGET_TYPE;

export const TARGET_TYPE_NAMES = Object.freeze({
  [PATCH_VALUE_TYPES.F32]: 'f32',
  [PATCH_VALUE_TYPES.U32]: 'u32',
  [PATCH_VALUE_TYPES.U16]: 'u16',
  [PATCH_VALUE_TYPES.U8]: 'u8',
});

export const TARGET_TYPE_BYTES = Object.freeze({
  [PATCH_VALUE_TYPES.F32]: 4,
  [PATCH_VALUE_TYPES.U32]: 4,
  [PATCH_VALUE_TYPES.U16]: 2,
  [PATCH_VALUE_TYPES.U8]: 1,
});

export const VALUE_TYPE_NAMES_BY_CODE = Object.freeze({
  [PATCH_VALUE_TYPES.F32]: 'f32',
  [PATCH_VALUE_TYPES.U32]: 'u32',
  [PATCH_VALUE_TYPES.I32]: 'i32',
  [PATCH_VALUE_TYPES.U16]: 'u16',
  [PATCH_VALUE_TYPES.U8]: 'u8',
  [PATCH_VALUE_TYPES.I16]: 'i16',
});

export const DIRTY_LAYOUT = 0x01;
export const DIRTY_GEOM = 0x02;
export const DIRTY_FIELD = 0x04;
export const DIRTY_CLASS_ALL = DIRTY_LAYOUT | DIRTY_GEOM | DIRTY_FIELD;
export const DEFAULT_DIRTY_CLASS_MASK = DIRTY_FIELD;

export const DIRTY_CLASS = Object.freeze({
  LAYOUT: DIRTY_LAYOUT,
  GEOM: DIRTY_GEOM,
  FIELD: DIRTY_FIELD,
});

// 16B statePatch entry 的 valueType 约束（与 ../ir/slots.mjs applySlotOps 写入规则一致）
export const PATCH_VALUE_SPEC = Object.freeze({
  [PATCH_VALUE_TYPES.F32]: Object.freeze({ code: PATCH_VALUE_TYPES.F32, name: 'f32', alignment: 4, isFloat: true, min: -Infinity, max: Infinity }),
  [PATCH_VALUE_TYPES.U32]: Object.freeze({ code: PATCH_VALUE_TYPES.U32, name: 'u32', alignment: 4, isFloat: false, min: 0, max: 0xffffffff }),
  [PATCH_VALUE_TYPES.I32]: Object.freeze({ code: PATCH_VALUE_TYPES.I32, name: 'i32', alignment: 4, isFloat: false, min: -0x80000000, max: 0x7fffffff }),
  [PATCH_VALUE_TYPES.U16]: Object.freeze({ code: PATCH_VALUE_TYPES.U16, name: 'u16', alignment: 2, isFloat: false, min: 0, max: 0xffff }),
  [PATCH_VALUE_TYPES.U8]: Object.freeze({ code: PATCH_VALUE_TYPES.U8, name: 'u8', alignment: 1, isFloat: false, min: 0, max: 0xff }),
  [PATCH_VALUE_TYPES.I16]: Object.freeze({ code: PATCH_VALUE_TYPES.I16, name: 'i16', alignment: 2, isFloat: false, min: -0x8000, max: 0x7fff }),
});

const VALUE_TYPE_INPUT_MAP = new Map([
  ['f32', PATCH_VALUE_TYPES.F32], ['float32', PATCH_VALUE_TYPES.F32],
  ['u32', PATCH_VALUE_TYPES.U32], ['uint32', PATCH_VALUE_TYPES.U32],
  ['i32', PATCH_VALUE_TYPES.I32], ['int32', PATCH_VALUE_TYPES.I32],
  ['u16', PATCH_VALUE_TYPES.U16], ['uint16', PATCH_VALUE_TYPES.U16],
  ['u8', PATCH_VALUE_TYPES.U8], ['uint8', PATCH_VALUE_TYPES.U8], ['byte', PATCH_VALUE_TYPES.U8],
  ['i16', PATCH_VALUE_TYPES.I16], ['int16', PATCH_VALUE_TYPES.I16],
]);

export function normalizePatchValueType(valueType) {
  if (typeof valueType === 'number') {
    return Number.isInteger(valueType) && PATCH_VALUE_SPEC[valueType] ? valueType : null;
  }
  if (typeof valueType === 'string') {
    return VALUE_TYPE_INPUT_MAP.get(valueType.toLowerCase()) ?? null;
  }
  return null;
}

export function normalizeSlotKind(kind) {
  if (typeof kind === 'number') {
    return Number.isInteger(kind) && SLOT_KIND_NAMES[kind] ? kind : null;
  }
  if (typeof kind === 'string') {
    const lower = kind.toLowerCase();
    return Object.hasOwn(SLOT_KIND_BY_NAME, lower) ? SLOT_KIND_BY_NAME[lower] : null;
  }
  return null;
}

export function normalizeTargetTypeCode(targetType) {
  if (typeof targetType === 'number') {
    return Number.isInteger(targetType) && TARGET_TYPE_NAMES[targetType] ? targetType : null;
  }
  if (typeof targetType === 'string') {
    const lower = targetType.toLowerCase();
    return Object.hasOwn(SLOT_TARGET_TYPE, lower) ? SLOT_TARGET_TYPE[lower] : null;
  }
  return null;
}

export const IR_SCHEMA_OPCODE_VALUES = Object.freeze([
  SET_F32,
  SET_U32,
  SET_I32,
  APPLY_STATE_PATCH,
  SET_VISIBLE,
]);

export function assertU32Value(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${value}`);
  }
  return value === 0 ? 0 : value;
}

function assertFloat32BitsArg(value, label) {
  if (typeof value !== 'number') {
    throw new TypeError(`${label}: expected number, got ${typeof value}`);
  }
  return value;
}

const f32BitsScratch = new DataView(new ArrayBuffer(4));

export function float32ToBits(value) {
  assertFloat32BitsArg(value, 'float32ToBits value');
  if (Number.isNaN(value)) return 0x7fc00000;
  f32BitsScratch.setFloat32(0, value, true);
  return f32BitsScratch.getUint32(0, true);
}

export function bitsToFloat32(bits) {
  assertU32Value(bits, 'bitsToFloat32 bits');
  f32BitsScratch.setUint32(0, bits >>> 0, true);
  return f32BitsScratch.getFloat32(0, true);
}

function fnv1aBytes(hash, bytes) {
  let h = hash >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function fnv1a32Text(text) {
  if (typeof text !== 'string') throw new TypeError(`fnv1a32Text: expected string, got ${typeof text}`);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h = fnv1aBytes(h, [code & 0xff, (code >>> 8) & 0xff]);
  }
  return h >>> 0;
}

export function computeSpecSchemaHash() {
  const words = [
    SPEC_VERSION,
    TEMPLATE_STRIDE, SLOT_STRIDE, NODE_STRIDE, DRAW_PLAN_STRIDE, ENV_BIND_STRIDE,
    STATE_PATCH_DIR_STRIDE, STATE_PATCH_OP_STRIDE, TEMPLATE_EXT_STRIDE, SLOT_META_EXT_STRIDE, STATE_META_EXT_STRIDE,
    SEC_ENV_BIND, SEC_STRINGS, SEC_TEMPLATES, SEC_NODES, SEC_SLOTS, SEC_DRAW_PLAN,
    SEC_STATE_PATCH_DIR, SEC_STATE_PATCH_OPS, SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32,
    SEC_STYLE_POOL_U16, SEC_STYLE_POOL_U8, SEC_TEMPLATE_EXT, SEC_SLOT_META_EXT, SEC_STATE_META_EXT,
    ...Object.values(TEMPLATE_FIELDS),
    ...Object.values(SLOT_FIELDS),
    ...Object.values(STATE_PATCH_DIR_FIELDS),
    ...Object.values(STATE_PATCH_OP_FIELDS),
    ...Object.values(TEMPLATE_EXT_FIELDS),
    ...Object.values(SLOT_META_EXT_FIELDS),
    ...Object.values(STATE_META_EXT_FIELDS),
    SLOT_KIND.TEXT, SLOT_KIND.IMAGE, SLOT_KIND.PROGRESS, SLOT_KIND.STATE, SLOT_KIND.VISIBILITY,
    SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, SLOT_FLAG_IS_OUT_OF_FLOW, SLOT_FLAG_HAS_TRANSITION, SLOT_FLAG_IS_PSEUDO_SLOT,
    SLOT_TARGET_TYPE.f32, SLOT_TARGET_TYPE.u32, SLOT_TARGET_TYPE.u16, SLOT_TARGET_TYPE.u8,
    PATCH_VALUE_TYPES.F32, PATCH_VALUE_TYPES.U32, PATCH_VALUE_TYPES.I32,
    PATCH_VALUE_TYPES.U16, PATCH_VALUE_TYPES.U8, PATCH_VALUE_TYPES.I16,
    ...IR_SCHEMA_OPCODE_VALUES,
    DIRTY_LAYOUT, DIRTY_GEOM, DIRTY_FIELD,
  ];
  const bytes = new Uint8Array(words.length * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) dv.setUint32(i * 4, words[i] >>> 0, true);
  let h = fnv1aBytes(0x811c9dc5, bytes);
  h ^= 0x51;
  h = Math.imul(h, 0x01000193) >>> 0;
  return h >>> 0;
}

export const EXPECTED_SCHEMA_HASH = computeSpecSchemaHash();
export const SCHEMA_HASH = EXPECTED_SCHEMA_HASH;
