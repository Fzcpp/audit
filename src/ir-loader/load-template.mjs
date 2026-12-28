import { readU16 } from '../ir/bytes.mjs';
import { decodeStringPool, getString, openContainer } from '../ir/container.mjs';
import { APPLY_STATE_PATCH } from '../ir/slots.mjs';
import {
  SPEC_VERSION,
  DIRTY_CLASS_ALL,
  DRAW_PLAN_STRIDE,
  EXPECTED_SCHEMA_HASH,
  NODE_STRIDE,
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
  SLOT_KIND_NAMES,
  SLOT_META_EXT_STRIDE,
  SLOT_STRIDE,
  SLOT_U32_FIELDS,
  STATE_META_EXT_STRIDE,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_DIR_U32_FIELDS,
  STATE_PATCH_OP_STRIDE,
  SLOT_META_EXT_U32_FIELDS,
  STATE_META_EXT_U32_FIELDS,
  TARGET_TYPE_BYTES,
  TARGET_TYPE_NAMES,
  TEMPLATE_EXT_STRIDE,
  TEMPLATE_EXT_U32_FIELDS,
  TEMPLATE_STRIDE,
  TEMPLATE_U32_FIELDS,
  U32_NONE,
  assertU32Value,
} from './format.mjs';
import {
  decodeAndValidatePatchEntries,
  decodeSlotMinMax,
  entryByteLengthForType,
} from './patch-codec.mjs';

const IS_LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const EMPTY_FROZEN_OPS = Object.freeze([]);
const VALUE_TYPE_POOL_KEY = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'u32', 4: 'u16', 5: 'u8', 6: 'u16' });
const VALIDATED_CTX = new WeakMap();

function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function checkFixedStrideSection(container, sec, expectedStride, label, name) {
  if (!sec) return null;
  if (sec.elementStride !== expectedStride) {
    throw new Error(`${label}: section ${name} (sectionType=${sec.sectionType}) elementStride ${sec.elementStride} != expected ${expectedStride}`);
  }
  const byteLength = expectedStride === 0 ? 0 : sec.elementCount * expectedStride;
  if (sec.elementStride > 0 && byteLength !== sec.byteLength) {
    throw new Error(`${label}: section ${name} byteLength ${sec.byteLength} != elementCount(${sec.elementCount}) * elementStride(${expectedStride}) = ${byteLength}`);
  }
  return sec;
}

function checkExpectedHashes(container, options, label) {
  const opts = options || {};
  const rawExpected = opts.expected;
  if (rawExpected !== null && rawExpected !== undefined && typeof rawExpected !== 'object') {
    throw new TypeError(`${label}: options.expected must be an object`);
  }
  const expected = rawExpected === null || rawExpected === undefined ? {} : rawExpected;

  const pairs = [
    ['schemaHash', expected.schemaHash !== undefined ? expected.schemaHash : opts.schemaHash],
    ['engineHash', expected.engineHash !== undefined ? expected.engineHash : opts.engineHash],
    ['fontProfileHash', expected.fontProfileHash !== undefined ? expected.fontProfileHash : opts.fontProfileHash],
  ];
  for (const [key, expectedValue] of pairs) {
    if (expectedValue === undefined) continue;
    assertU32Value(expectedValue, `${label}: expected.${key}`);
    const actual = container[key];
    if (actual !== 0 && actual !== expectedValue) {
      throw new Error(`${label}: ${key} mismatch (container header ${hex32(actual)} != expected ${hex32(expectedValue)})`);
    }
  }
}

const SECTION_LAYOUTS = [
  [SEC_NODES, 'SEC_NODES', NODE_STRIDE, 'u32'],
  [SEC_DRAW_PLAN, 'SEC_DRAW_PLAN', DRAW_PLAN_STRIDE, 'u32'],
  [SEC_TEMPLATES, 'SEC_TEMPLATES', TEMPLATE_STRIDE, 'u32'],
  [SEC_SLOTS, 'SEC_SLOTS', SLOT_STRIDE, 'u32'],
  [SEC_STATE_PATCH_DIR, 'SEC_STATE_PATCH_DIR', STATE_PATCH_DIR_STRIDE, 'u32'],
  [SEC_STATE_PATCH_OPS, 'SEC_STATE_PATCH_OPS', STATE_PATCH_OP_STRIDE, 'u32'],
  [SEC_STYLE_POOL_F32, 'SEC_STYLE_POOL_F32', 4, 'f32'],
  [SEC_STYLE_POOL_U32, 'SEC_STYLE_POOL_U32', 4, 'u32'],
  [SEC_STYLE_POOL_U16, 'SEC_STYLE_POOL_U16', 2, 'u16'],
  [SEC_STYLE_POOL_U8, 'SEC_STYLE_POOL_U8', 1, 'u8'],
  [SEC_TEMPLATE_EXT, 'SEC_TEMPLATE_EXT', TEMPLATE_EXT_STRIDE, 'u32'],
  [SEC_SLOT_META_EXT, 'SEC_SLOT_META_EXT', SLOT_META_EXT_STRIDE, 'u32'],
  [SEC_STATE_META_EXT, 'SEC_STATE_META_EXT', STATE_META_EXT_STRIDE, 'u32'],
];

const REQUIRED_SECTION_TYPES = new Set([
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_SLOTS,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
]);

function checkRangeFit(start, length, total, label) {
  if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0 || start > total || length > total - start) {
    throw new RangeError(`${label}: range [${start}, ${start + length}) out of bounds of size ${total}`);
  }
}

function internalValidatePackage(source, options, label) {
  if (!IS_LITTLE_ENDIAN) throw new Error(`${label}: host must be little-endian for TypedArray views`);

  const opts = options || {};
  const expectedVersion = opts.expectedVersion === undefined ? undefined : opts.expectedVersion;
  const container = openContainer(source, expectedVersion === undefined ? {} : { expectedVersion });
  const sourceBuffer = container.buffer;
  const sourceByteOffset = container.byteOffset;
  const sourceByteLength = container.byteLength;
  const bytes = container.bytes;
  // Non-4-aligned sub-view sources are rejected downstream by the view
  // constructors (decodeStringPool / container views) with an alignment
  // RangeError; aligned sources keep the zero-copy path untouched.
  if (bytes.byteLength !== container.byteLength) {
    throw new RangeError(`${label}: input byteLength mismatch`);
  }
  if (readU16(bytes, 26) !== 0) {
    throw new Error(`${label}: header reserved field at offset 26 must be 0`);
  }
  checkExpectedHashes(container, opts, label);

  const sectionsByType = new Map();
  for (const sec of container.sections) {
    if (sectionsByType.has(sec.sectionType)) {
      if (REQUIRED_SECTION_TYPES.has(sec.sectionType) || SECTION_LAYOUTS.some((row) => row[0] === sec.sectionType) || sec.sectionType === SEC_STRINGS) {
        throw new Error(`${label}: duplicate sectionType ${sec.sectionType} (0x${sec.sectionType.toString(16)})`);
      }
    } else {
      sectionsByType.set(sec.sectionType, sec);
    }
  }

  for (const [sectionType, name, stride] of SECTION_LAYOUTS) {
    const sec = sectionsByType.get(sectionType) || null;
    if (sec) checkFixedStrideSection(container, sec, stride, label, name);
    else if (REQUIRED_SECTION_TYPES.has(sectionType)) {
      throw new Error(`${label}: missing required section ${name} (sectionType=${sectionType})`);
    }
  }

  // 字符串池（encodeStringPool / decodeStringPool UTF-16 格式）
  const stringsSec = sectionsByType.get(SEC_STRINGS);
  if (!stringsSec) throw new Error(`${label}: missing required section SEC_STRINGS (0x0002)`);
  if (stringsSec.elementStride !== 0) {
    throw new Error(`${label}: SEC_STRINGS elementStride must be 0, got ${stringsSec.elementStride}`);
  }
  const pool = decodeStringPool(container.viewU8(stringsSec.index), 0);
  const stringCount = pool.offsets.length - 1;
  const poolByteLength = 12 + pool.offsets.length * 4 + pool.units.length * 2;
  if (stringsSec.byteLength !== poolByteLength) {
    throw new Error(`${label}: SEC_STRINGS byteLength ${stringsSec.byteLength} != pool byteLength ${poolByteLength} (stringCount=${stringCount}, unitCount=${pool.units.length})`);
  }
  if (pool.offsets[0] !== 0) {
    throw new Error(`${label}: SEC_STRINGS offsets[0] must be 0, got ${pool.offsets[0]}`);
  }
  if (pool.offsets[stringCount] !== pool.units.length) {
    throw new Error(`${label}: SEC_STRINGS trailing offset ${pool.offsets[stringCount]} != unitCount ${pool.units.length}`);
  }
  if (stringsSec.elementCount !== stringCount) {
    throw new Error(`${label}: SEC_STRINGS elementCount ${stringsSec.elementCount} != stringCount ${stringCount}`);
  }

  const requireStringIdx = (idx, refLabel) => {
    if (!Number.isInteger(idx) || idx < 0 || idx >= stringCount) {
      throw new RangeError(`${label}: ${refLabel} string index ${idx} out of range [0, ${stringCount})`);
    }
  };

  // 实例默认池字节长度与视图（按目标类型）
  const poolSections = {
    f32: sectionsByType.get(SEC_STYLE_POOL_F32) || null,
    u32: sectionsByType.get(SEC_STYLE_POOL_U32) || null,
    u16: sectionsByType.get(SEC_STYLE_POOL_U16) || null,
    u8: sectionsByType.get(SEC_STYLE_POOL_U8) || null,
  };
  const poolByteLengths = {
    f32: poolSections.f32 ? poolSections.f32.byteLength : 0,
    u32: poolSections.u32 ? poolSections.u32.byteLength : 0,
    u16: poolSections.u16 ? poolSections.u16.byteLength : 0,
    u8: poolSections.u8 ? poolSections.u8.byteLength : 0,
  };

  // statePatch 目录 + 16B entry 指令流校验
  const dirSec = sectionsByType.get(SEC_STATE_PATCH_DIR);
  const opsSec = sectionsByType.get(SEC_STATE_PATCH_OPS);
  const stateMetaSec = sectionsByType.get(SEC_STATE_META_EXT);
  const stateDirCount = dirSec.elementCount;
  if (stateMetaSec.elementCount !== stateDirCount) {
    throw new Error(`${label}: SEC_STATE_META_EXT elementCount ${stateMetaSec.elementCount} != SEC_STATE_PATCH_DIR elementCount ${stateDirCount}`);
  }
  const dirU32 = container.viewU32(dirSec.index);
  const stateMetaU32 = container.viewU32(stateMetaSec.index);
  const opsBytes = container.viewU8(opsSec.index);

  const stateEntries = new Array(stateDirCount);
  for (let i = 0; i < stateDirCount; i += 1) {
    const base = i * STATE_PATCH_DIR_U32_FIELDS;
    const entryByteOffset = dirU32[base];
    const entryCount = dirU32[base + 1];
    const dirtyClassMask = dirU32[base + 2];
    const metaBase = i * STATE_META_EXT_U32_FIELDS;
    const stateId = stateMetaU32[metaBase];
    if (stateMetaU32[metaBase + 1] !== 0) {
      throw new Error(`${label}: SEC_STATE_META_EXT[${i}] reserved field must be 0`);
    }
    if ((dirtyClassMask & ~DIRTY_CLASS_ALL) !== 0) {
      throw new Error(`${label}: statePatch[${i}] dirtyClassMask 0x${dirtyClassMask.toString(16)} contains unknown bits`);
    }
    if (entryByteOffset % 4 !== 0) {
      throw new Error(`${label}: statePatch[${i}] entryByteOffsetInPatchOps ${entryByteOffset} is not 4-byte aligned`);
    }
    const entryBytes = entryCount * STATE_PATCH_OP_STRIDE;
    if (entryByteOffset > opsBytes.byteLength || entryBytes > opsBytes.byteLength - entryByteOffset) {
      throw new RangeError(`${label}: statePatch[${i}] (stateId=${stateId}) ops byte range [${entryByteOffset}, ${entryByteOffset + entryBytes}) out of bounds of SEC_STATE_PATCH_OPS byteLength ${opsBytes.byteLength}`);
    }
    const decoded = decodeAndValidatePatchEntries(
      opsBytes,
      entryByteOffset,
      entryCount,
      `${label} statePatch[${i}](stateId=${stateId})`,
    );
    stateEntries[i] = decoded;
  }

  // 槽位表 + 槽位扩展元数据校验（字符串 idx、kind、targetType、min/max、字节偏移对齐）
  const slotsSec = sectionsByType.get(SEC_SLOTS);
  const slotExtSec = sectionsByType.get(SEC_SLOT_META_EXT);
  const slotCount = slotsSec.elementCount;
  if (slotExtSec.elementCount !== slotCount) {
    throw new Error(`${label}: SEC_SLOT_META_EXT elementCount ${slotExtSec.elementCount} != SEC_SLOTS elementCount ${slotCount}`);
  }
  const slotsU32 = container.viewU32(slotsSec.index);
  const slotExtU32 = container.viewU32(slotExtSec.index);
  const slotDecodedMeta = new Array(slotCount);

  for (let s = 0; s < slotCount; s += 1) {
    const sb = s * SLOT_U32_FIELDS;
    const eb = s * SLOT_META_EXT_U32_FIELDS;
    const slotKind = slotsU32[sb];
    const fieldByteOffset = slotsU32[sb + 2];
    const slotFlags = slotsU32[sb + 4];
    const nameStrIdx = slotExtU32[eb];
    const targetTypeCode = slotExtU32[eb + 1];
    const extFlags = slotExtU32[eb + 2];
    const minBits = slotExtU32[eb + 3];
    const maxBits = slotExtU32[eb + 4];

    if (!SLOT_KIND_NAMES[slotKind]) {
      throw new Error(`${label}: slot[${s}] invalid slotKind ${slotKind} (expected 1..5)`);
    }
    if ((slotFlags & ~SLOT_ALLOWED_FLAGS) !== 0) {
      throw new Error(`${label}: slot[${s}] unknown slotFlags bits 0x${slotFlags.toString(16)}`);
    }
    requireStringIdx(nameStrIdx, `slot[${s}].nameStrIdx`);
    const targetTypeName = TARGET_TYPE_NAMES[targetTypeCode];
    if (!targetTypeName) {
      throw new Error(`${label}: slot[${s}] invalid targetType code ${targetTypeCode} (expected f32/u32/u16/u8 codes)`);
    }
    const bpe = TARGET_TYPE_BYTES[targetTypeCode];
    if (fieldByteOffset % bpe !== 0) {
      throw new RangeError(`${label}: slot[${s}] byteOffset ${fieldByteOffset} is not ${bpe}-byte aligned for ${targetTypeName}`);
    }
    const minMax = decodeSlotMinMax(extFlags, minBits, maxBits, `${label} slot[${s}]`);
    slotDecodedMeta[s] = { slotKind, fieldByteOffset, slotFlags, nameStrIdx, targetTypeCode, targetTypeName, ...minMax };
  }

  // 模板表 + 模板扩展区段（slot/state 区间、默认字段块区间、字符串引用）
  const tplSec = sectionsByType.get(SEC_TEMPLATES);
  const tplExtSec = sectionsByType.get(SEC_TEMPLATE_EXT);
  const templateCount = tplSec.elementCount;
  if (tplExtSec.elementCount !== templateCount) {
    throw new Error(`${label}: SEC_TEMPLATE_EXT elementCount ${tplExtSec.elementCount} != SEC_TEMPLATES elementCount ${templateCount}`);
  }
  const nodesSec = sectionsByType.get(SEC_NODES) || null;
  const nodesU32 = nodesSec ? container.viewU32(nodesSec.index) : null;
  const tplU32 = container.viewU32(tplSec.index);
  const tplExtU32 = container.viewU32(tplExtSec.index);

  const templatesMeta = new Array(templateCount);
  const seenTemplateIds = new Map();
  const seenTemplateKeys = new Set();
  for (let t = 0; t < templateCount; t += 1) {
    const tb = t * TEMPLATE_U32_FIELDS;
    const eb = t * TEMPLATE_EXT_U32_FIELDS;
    const templateSourceStrIdx = tplU32[tb];
    const variantKeyStrIdx = tplU32[tb + 1];
    const variantOfTemplateId = tplU32[tb + 2];
    const nodeCount = tplU32[tb + 3];
    const firstNodeIndex = tplU32[tb + 4];
    const slotCountT = tplU32[tb + 5];
    const firstSlotIndex = tplU32[tb + 6];
    const flags = tplU32[tb + 7];

    const templateIdValue = tplExtU32[eb + 1];
    const identityKey = `${templateIdValue}#${variantKeyStrIdx}#${variantOfTemplateId}`;
    if (seenTemplateIds.has(identityKey)) {
      throw new Error(`${label}: duplicate templateId ${templateIdValue} (template[${t}] has the same (templateId, variantKey, variantOf) identity as template[${seenTemplateIds.get(identityKey)}])`);
    }
    seenTemplateIds.set(identityKey, t);
    const templateKeyValue = tplExtU32[eb];
    if (seenTemplateKeys.has(templateKeyValue)) {
      throw new Error(`${label}: duplicate templateKeyU32 ${templateKeyValue} (template[${t}] collides with an earlier template)`);
    }
    seenTemplateKeys.add(templateKeyValue);

    requireStringIdx(templateSourceStrIdx, `template[${t}].templateSourceStrIdx`);
    if (variantKeyStrIdx !== U32_NONE) requireStringIdx(variantKeyStrIdx, `template[${t}].variantKeyStrIdx`);
    if (variantOfTemplateId !== U32_NONE && variantOfTemplateId >= templateCount) {
      throw new RangeError(`${label}: template[${t}].variantOfTemplateId ${variantOfTemplateId} out of range [0, ${templateCount})`);
    }

    if (firstSlotIndex > slotCount || slotCountT > slotCount - firstSlotIndex) {
      throw new RangeError(`${label}: template[${t}] slot range [${firstSlotIndex}, ${firstSlotIndex + slotCountT}) out of bounds of slotCount ${slotCount}`);
    }

    const statePatchStart = tplExtU32[eb + 2];
    const statePatchCount = tplExtU32[eb + 3];
    if (statePatchStart > stateDirCount || statePatchCount > stateDirCount - statePatchStart) {
      throw new RangeError(`${label}: template[${t}] statePatch range [${statePatchStart}, ${statePatchStart + statePatchCount}) out of bounds of statePatchCount ${stateDirCount}`);
    }

    if (nodesSec) {
      if (firstNodeIndex > nodesSec.elementCount || nodeCount > nodesSec.elementCount - firstNodeIndex) {
        throw new RangeError(`${label}: template[${t}] node range [${firstNodeIndex}, ${firstNodeIndex + nodeCount}) out of bounds of nodeCount ${nodesSec.elementCount}`);
      }
      for (let n = 0; n < nodeCount; n += 1) {
        const nb = (firstNodeIndex + n) * 8;
        const parentLocalIndex = nodesU32[nb];
        if (parentLocalIndex !== U32_NONE && parentLocalIndex >= nodeCount) {
          throw new RangeError(`${label}: template[${t}] node[${n}] parentLocalIndex ${parentLocalIndex} out of range [0, ${nodeCount})`);
        }
        requireStringIdx(nodesU32[nb + 1], `template[${t}].node[${n}].tagStrIdx`);
      }
    }

    const blockRanges = {
      f32: [tplExtU32[eb + 4], tplExtU32[eb + 5]],
      u32: [tplExtU32[eb + 6], tplExtU32[eb + 7]],
      u16: [tplExtU32[eb + 8], tplExtU32[eb + 9]],
      u8: [tplExtU32[eb + 10], tplExtU32[eb + 11]],
    };
    for (const key of ['f32', 'u32', 'u16', 'u8']) {
      const [off, len] = blockRanges[key];
      const align = TARGET_TYPE_BYTES[key === 'f32' ? 1 : key === 'u32' ? 2 : key === 'u16' ? 4 : 5];
      if (off % align !== 0 || len % align !== 0) {
        throw new RangeError(`${label}: template[${t}] default ${key} block offset ${off}/length ${len} not ${align}-byte aligned`);
      }
      checkRangeFit(off, len, poolByteLengths[key], `${label} template[${t}] default ${key} block`);
    }

    const seenStateIds = new Set();
    for (let s = 0; s < statePatchCount; s += 1) {
      const stateDirIndex = statePatchStart + s;
      const stateId = stateMetaU32[stateDirIndex * STATE_META_EXT_U32_FIELDS];
      if (seenStateIds.has(stateId)) {
        throw new Error(`${label}: template[${t}] duplicate stateId ${stateId}`);
      }
      seenStateIds.add(stateId);
    }

    templatesMeta[t] = {
      templateIndex: t,
      templateKeyU32: tplExtU32[eb],
      templateId: tplExtU32[eb + 1],
      templateSourceStrIdx,
      variantKeyStrIdx,
      variantOfTemplateId,
      nodeCount,
      firstNodeIndex,
      slotStart: firstSlotIndex,
      slotCount: slotCountT,
      statePatchStart,
      statePatchCount,
      flags,
      blockRanges,
    };
  }

  // 跨引用完整性：slot byteOffset 与 statePatch entry 目标字节偏移均须落在模板实例字段块有效范围内
  // （模板默认块 byteLength 非 0 时按该模板块长度约束，为 0 时回退全局实例默认池字节长度）。
  for (const tm of templatesMeta) {
    const effectiveLimit = (key) => (tm.blockRanges[key][1] > 0 ? tm.blockRanges[key][1] : poolByteLengths[key]);

    for (let i = 0; i < tm.slotCount; i += 1) {
      const s = tm.slotStart + i;
      const meta = slotDecodedMeta[s];
      const limit = effectiveLimit(meta.targetTypeName);
      const bpe = TARGET_TYPE_BYTES[meta.targetTypeCode];
      if (meta.fieldByteOffset > limit || bpe > limit - meta.fieldByteOffset) {
        throw new RangeError(
          `${label}: template[${tm.templateIndex}] slot[${s}] byteOffset ${meta.fieldByteOffset} (+${bpe}B ${meta.targetTypeName}) out of bounds of instance block byteLength ${limit}`,
        );
      }
    }

    for (let i = 0; i < tm.statePatchCount; i += 1) {
      const stateDirIndex = tm.statePatchStart + i;
      const entries = stateEntries[stateDirIndex];
      const stateId = stateMetaU32[stateDirIndex * STATE_META_EXT_U32_FIELDS];
      for (let e = 0; e < entries.length; e += 1) {
        const entryOffset = entries[e][0];
        const valueTypeCode = entries[e][1];
        const poolKey = VALUE_TYPE_POOL_KEY[valueTypeCode];
        const limit = effectiveLimit(poolKey);
        const writeBytes = entryByteLengthForType(valueTypeCode);
        if (entryOffset > limit || writeBytes > limit - entryOffset) {
          throw new RangeError(
            `${label}: template[${tm.templateIndex}] statePatch stateId=${stateId} entry[${e}] byteOffset ${entryOffset} (+${writeBytes}B ${poolKey}) out of bounds of instance block byteLength ${limit}`,
          );
        }
      }
    }
  }

  return {
    container,
    sourceBuffer,
    sourceByteOffset,
    sourceByteLength,
    pool,
    stringCount,
    slotsU32,
    slotDecodedMeta,
    stateEntries,
    stateMetaU32,
    dirU32,
    templatesMeta,
    poolSections,
    poolViews: {
      f32: poolSections.f32 ? container.viewF32(poolSections.f32.index) : null,
      u32: poolSections.u32 ? container.viewU32(poolSections.u32.index) : null,
      u16: poolSections.u16 ? container.viewU16(poolSections.u16.index) : null,
      u8: poolSections.u8 ? container.viewU8(poolSections.u8.index) : null,
    },
  };
}

function decodePoolString(pool, idx) {
  const { offsets, units } = pool;
  const start = offsets[idx];
  const end = offsets[idx + 1];
  if (start === undefined) return getString(pool, idx);
  if (start === end) return '';
  if (end - start <= 8192) return String.fromCharCode.apply(null, units.subarray(start, end));
  return getString(pool, idx);
}

// Source-binding for the token fast path (M272-R3): when a source argument is
// supplied alongside a token it must denote the exact byte range the context
// was validated from (buffer identity + byteOffset + byteLength, never view
// object identity); anything else — including null/undefined, a non-view
// value, or a view over different bytes — is a TypeError. ArrayBuffer sources
// resolve to (buffer, 0, byteLength) exactly as asUint8Array would see them.
function assertContextSource(ctx, source, label) {
  const container = ctx.container;
  let ok = false;
  if (source instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && source instanceof SharedArrayBuffer)) {
    ok = source === container.buffer && container.byteOffset === 0 && container.byteLength === source.byteLength;
  } else if (ArrayBuffer.isView(source)) {
    ok = source.buffer === container.buffer && source.byteOffset === container.byteOffset && source.byteLength === container.byteLength;
  }
  if (!ok) {
    throw new TypeError(`${label}: options.validatedContext was created from different source bytes; refusing to reuse it (pass the same buffer/view it was created from, or open without a context)`);
  }
}

// Cheap re-check of the token path's validation-shaped options against the
// already-parsed container header (M272-R3): expected* hashes and
// expectedVersion follow the exact fresh-open error text
// (checkExpectedHashes / openContainer), so a token cannot smuggle past a
// requirement the caller still states at open time. The rest of the package
// is not revalidated — that remains the validate-once fast path.
function checkContextExpected(ctx, options, label) {
  const container = ctx.container;
  const opts = options || {};
  if (opts.expectedVersion !== undefined && container.formatVersion !== opts.expectedVersion) {
    throw new Error(`openContainer: unsupported formatVersion ${container.formatVersion} (expected ${opts.expectedVersion})`);
  }
  checkExpectedHashes(container, opts, label);
}

function resolveValidatedContext(source, options, label) {
  const opts = options || {};
  if (opts.validatedContext !== undefined && opts.validatedContext !== null) {
    const ctx = VALIDATED_CTX.get(opts.validatedContext);
    if (!ctx) {
      throw new TypeError(`${label}: options.validatedContext is not a context returned by createValidatedContext`);
    }
    assertContextSource(ctx, source, label);
    checkContextExpected(ctx, opts, label);
    return ctx;
  }
  return internalValidatePackage(source, opts, label);
}

// Validate-once context (M272): createValidatedContext runs the full
// internalValidatePackage once and returns an opaque token. Passing
// { validatedContext: token } to validatePackage / openTemplatePackage /
// openTemplateDescriptors reuses that validation instead of re-checking the
// whole package on every call (the cold-normalize cost M268 left behind).
// The token binds the exact bytes validated at creation time via WeakMap.
// While a token is supplied the source argument is still checked against
// that binding (buffer identity + byteOffset + byteLength) and mismatches
// throw TypeError — a token can never stand in for different bytes. The
// validation-shaped options (expected / schemaHash / engineHash /
// fontProfileHash / expectedVersion) are re-checked cheaply against the
// parsed container header on the token path, with the same error text as a
// fresh open; pass them to createValidatedContext too if they must also
// gate the original full validation. Bytes are NOT copied: returned
// defaultBytes/stringPool views still alias the source buffer, so in-place
// mutation of the source remains visible (same as fresh opens) — therefore
// callers MUST NOT mutate the source bytes after createValidatedContext:
// the token path trusts the creation-time validation result, while a fresh
// open re-reads the mutated bytes. Different tokens never share state;
// there is no identity-based caching of arbitrary inputs, so distinct byte
// contents can never be conflated.
export function createValidatedContext(arrayBufferOrUint8Array, options = {}) {
  const opts = options || {};
  const { validatedContext: _dropped, ...rest } = opts;
  const ctx = internalValidatePackage(arrayBufferOrUint8Array, rest, 'createValidatedContext');
  const token = Object.freeze({});
  VALIDATED_CTX.set(token, ctx);
  return token;
}

export function validatePackage(arrayBufferOrUint8Array, options = {}) {
  const ctx = resolveValidatedContext(arrayBufferOrUint8Array, options, 'validatePackage');
  return {
    valid: true,
    formatVersion: ctx.container.formatVersion,
    schemaHash: ctx.container.schemaHash,
    engineHash: ctx.container.engineHash,
    fontProfileHash: ctx.container.fontProfileHash,
    sectionCount: ctx.container.sectionCount,
    templateCount: ctx.templatesMeta.length,
    slotCount: ctx.slotsU32.length / SLOT_U32_FIELDS,
    stateCount: ctx.stateEntries.length,
    stringCount: ctx.stringCount,
    templates: ctx.templatesMeta.map((m) => ({
      templateIndex: m.templateIndex,
      templateId: m.templateId,
      templateKeyU32: m.templateKeyU32,
      nodeCount: m.nodeCount,
      slotStart: m.slotStart,
      slotCount: m.slotCount,
      statePatchStart: m.statePatchStart,
      statePatchCount: m.statePatchCount,
    })),
  };
}

export function isValidPackage(arrayBufferOrUint8Array, options = {}) {
  try {
    validatePackage(arrayBufferOrUint8Array, options);
    return true;
  } catch {
    return false;
  }
}

function buildStateDescriptor(ctx, stateDirIndex, localStateIndex) {
  const eb = stateDirIndex * STATE_PATCH_DIR_U32_FIELDS;
  const stateId = ctx.stateMetaU32[stateDirIndex * STATE_META_EXT_U32_FIELDS];
  const dirtyClassMask = ctx.dirU32[eb + 2];
  const flagsAndTransitionSpec = ctx.dirU32[eb + 3];
  const opsByteOffset = ctx.dirU32[eb];
  const entryCount = ctx.dirU32[eb + 1];
  const entries = ctx.stateEntries[stateDirIndex];
  const ops = entries.length === 0
    ? EMPTY_FROZEN_OPS
    : Object.freeze([
      Object.freeze({
        op: APPLY_STATE_PATCH,
        instanceByteOffset: 0,
        baseByteOffset: 0,
        patches: entries,
      }),
    ]);
  return Object.freeze({
    index: localStateIndex,
    stateIndex: stateDirIndex,
    stateId,
    dirtyClassMask,
    flagsAndTransitionSpec,
    transitionSpecId: flagsAndTransitionSpec & 0xffff,
    opsByteOffset,
    opsByteLength: entryCount * STATE_PATCH_OP_STRIDE,
    entryCount,
    entries,
    patches: entries,
    ops,
  });
}

function buildSlotDescriptor(ctx, slotIdx, localSlotIndex) {
  const meta = ctx.slotDecodedMeta[slotIdx];
  const sb = slotIdx * SLOT_U32_FIELDS;
  // 槽位描述符保持可变纯对象：air1-runtime-bridge 等消费者会在自己打开的副本上
  // 挂载 contentByteOffset 或覆写 byteOffset；每次 open 都从源重建描述符，
  // 因此单次打开的改写不会污染后续挂载的默认值。
  return {
    index: slotIdx,
    slotIndex: slotIdx,
    localIndex: localSlotIndex,
    slotLocalIndex: localSlotIndex,
    name: decodePoolString(ctx.pool, meta.nameStrIdx),
    nameStringIdx: meta.nameStrIdx,
    nameStrIdx: meta.nameStrIdx,
    type: SLOT_KIND_NAMES[meta.slotKind],
    kind: meta.slotKind,
    slotKind: meta.slotKind,
    targetType: meta.targetTypeName,
    byteOffset: meta.fieldByteOffset,
    fieldByteOffset: meta.fieldByteOffset,
    fieldByteOffsetInInstanceBlock: meta.fieldByteOffset,
    flags: meta.slotFlags,
    slotFlags: meta.slotFlags,
    intrinsicWidthIsolation: (meta.slotFlags & 0x01) !== 0,
    min: meta.min,
    max: meta.max,
    ownerNodeLocalIndex: ctx.slotsU32[sb + 1],
    capacity: ctx.slotsU32[sb + 3],
    param0: ctx.slotsU32[sb + 5],
    param1: ctx.slotsU32[sb + 6],
    param2: ctx.slotsU32[sb + 7],
  };
}

function buildTemplateDescriptor(ctx, templateIndex, options) {
  const meta = ctx.templatesMeta[templateIndex];
  const copy = options.copy === true || options.zeroCopy === false || options.copyDefaults === true;

  const sliceBlock = (key, Ctor) => {
    const view = ctx.poolViews[key];
    const [byteOffset, byteLength] = meta.blockRanges[key];
    if (!view) return new Ctor(0);
    const bpe = Ctor.BYTES_PER_ELEMENT;
    const start = byteOffset / bpe;
    const end = (byteOffset + byteLength) / bpe;
    const sub = view.subarray(start, end);
    return copy ? sub.slice() : sub;
  };

  const defaultBytes = {
    f32: sliceBlock('f32', Float32Array),
    u32: sliceBlock('u32', Uint32Array),
    u16: sliceBlock('u16', Uint16Array),
    u8: sliceBlock('u8', Uint8Array),
  };

  const slots = new Array(meta.slotCount);
  for (let i = 0; i < meta.slotCount; i += 1) {
    slots[i] = buildSlotDescriptor(ctx, meta.slotStart + i, i);
  }
  const states = new Array(meta.statePatchCount);
  for (let i = 0; i < meta.statePatchCount; i += 1) {
    states[i] = buildStateDescriptor(ctx, meta.statePatchStart + i, i);
  }

  return Object.freeze({
    templateIndex,
    templateId: meta.templateId,
    templateKeyU32: meta.templateKeyU32,
    nodeCount: meta.nodeCount,
    firstNodeIndex: meta.firstNodeIndex,
    templateSourceStrIdx: meta.templateSourceStrIdx,
    templateSourceId: decodePoolString(ctx.pool, meta.templateSourceStrIdx),
    variantKeyStrIdx: meta.variantKeyStrIdx,
    variantKey: meta.variantKeyStrIdx === U32_NONE ? null : decodePoolString(ctx.pool, meta.variantKeyStrIdx),
    variantOfTemplateId: meta.variantOfTemplateId === U32_NONE ? null : meta.variantOfTemplateId,
    flags: meta.flags,
    slotStart: meta.slotStart,
    firstSlotIndex: meta.slotStart,
    slotCount: meta.slotCount,
    statePatchStart: meta.statePatchStart,
    stateCount: meta.statePatchCount,
    statePatchCount: meta.statePatchCount,
    defaultBytes,
    defaultByteOffsets: {
      f32: meta.blockRanges.f32[0],
      u32: meta.blockRanges.u32[0],
      u16: meta.blockRanges.u16[0],
      u8: meta.blockRanges.u8[0],
    },
    defaultByteLengths: {
      f32: meta.blockRanges.f32[1],
      u32: meta.blockRanges.u32[1],
      u16: meta.blockRanges.u16[1],
      u8: meta.blockRanges.u8[1],
    },
    slots,
    states,
    sourceBuffer: ctx.sourceBuffer,
    sourceByteOffset: ctx.sourceByteOffset,
    sourceByteLength: ctx.sourceByteLength,
    schemaHash: ctx.container.schemaHash,
    engineHash: ctx.container.engineHash,
    fontProfileHash: ctx.container.fontProfileHash,
    formatVersion: ctx.container.formatVersion,
    specVersion: SPEC_VERSION,
    stringPool: ctx.pool,
  });
}

function resolveTemplateIndex(ctx, options, label) {
  const count = ctx.templatesMeta.length;
  const opts = options || {};
  const hasIndex = opts.templateIndex !== undefined && opts.templateIndex !== null;
  const hasId = opts.templateId !== undefined && opts.templateId !== null;
  const hasKey = opts.templateKeyU32 !== undefined && opts.templateKeyU32 !== null;
  if (!hasIndex && !hasId && !hasKey) {
    if (count === 0) throw new RangeError(`${label}: package contains no templates`);
    return 0;
  }
  let resolved = -1;
  const select = (idx, selectorLabel) => {
    if (resolved === -1) {
      resolved = idx;
      return;
    }
    if (resolved !== idx) {
      throw new Error(`${label}: conflicting template selector (${selectorLabel} resolves to template[${idx}], earlier selector resolved to template[${resolved}])`);
    }
  };
  if (hasIndex) {
    if (!Number.isInteger(opts.templateIndex) || opts.templateIndex < 0 || opts.templateIndex >= count) {
      throw new RangeError(`${label}: templateIndex ${opts.templateIndex} out of range [0, ${count})`);
    }
    select(opts.templateIndex, 'templateIndex');
  }
  let idMatches = null;
  if (hasId) {
    const matches = [];
    for (let i = 0; i < count; i += 1) {
      if (ctx.templatesMeta[i].templateId === opts.templateId) matches.push(i);
    }
    if (matches.length === 0) throw new Error(`${label}: templateId ${opts.templateId} not found in package (${count} templates)`);
    if (matches.length > 1) {
      if (resolved !== -1) {
        if (!matches.includes(resolved)) {
          throw new Error(`${label}: conflicting template selector (templateId resolves to templates [${matches.join(', ')}], earlier selector resolved to template[${resolved}])`);
        }
      } else if (!hasKey) {
        throw new Error(`${label}: ambiguous templateId ${opts.templateId} matches ${matches.length} templates [${matches.join(', ')}]; disambiguate with templateIndex or templateKeyU32`);
      }
      // hasKey 时由下方 templateKeyU32 选择器选定唯一行，并校验该行 ∈ matches 集合（见 hasKey 分支）
      idMatches = matches;
    } else {
      select(matches[0], 'templateId');
    }
  }
  if (hasKey) {
    const idx = ctx.templatesMeta.findIndex((m) => m.templateKeyU32 === opts.templateKeyU32);
    if (idx < 0) throw new Error(`${label}: templateKeyU32 ${opts.templateKeyU32} not found in package (${count} templates)`);
    if (idMatches !== null && !idMatches.includes(idx)) {
      throw new Error(`${label}: conflicting template selector (templateKeyU32 resolves to template[${idx}], not in templateId matches [${idMatches.join(', ')}])`);
    }
    select(idx, 'templateKeyU32');
  }
  return resolved;
}

export function openTemplatePackage(arrayBufferOrUint8Array, options = {}) {
  const opts = options || {};
  const ctx = resolveValidatedContext(arrayBufferOrUint8Array, opts, 'openTemplatePackage');
  const templateIndex = resolveTemplateIndex(ctx, opts, 'openTemplatePackage');
  return buildTemplateDescriptor(ctx, templateIndex, opts);
}

export function openTemplateDescriptors(arrayBufferOrUint8Array, options = {}) {
  const opts = options || {};
  const ctx = resolveValidatedContext(arrayBufferOrUint8Array, opts, 'openTemplateDescriptors');
  const out = new Array(ctx.templatesMeta.length);
  for (let i = 0; i < ctx.templatesMeta.length; i += 1) {
    out[i] = buildTemplateDescriptor(ctx, ctx.templatesMeta[i].templateIndex, opts);
  }
  return out;
}

// 把 statePatch 转成 ../ir/slots.mjs applySlotOps(target, ops, dirtyRanges) 可直接消费的 op 列表。
// 默认 instanceBaseByteOffset = 0 时直接返回模板加载阶段缓存的冻结 op 数组（零临时分配）。
// 偏移映射（精确对应 slots.mjs:263-264 与 :112-117）：
//   poolByteOffset = op.instanceByteOffset + entry[0](slotByteOffsetInPool)
//   viewByteOffset = poolByteOffset - viewBasePoolOffset（target.poolByteOffset ?? target.viewByteOffset ?? 0）
// 其中 entry 的字节偏移与其 valueType 对应的 TypedArray 视图一一对应（F32→f32、U32→u32、I32→i32||u32、
// U16/I16→u16、U8→u8），view[viewByteOffset / BYTES_PER_ELEMENT] 即目标元素；每次写入记录的 dirty 区间为
// [viewBasePoolOffset + viewByteOffset, +writeBytes)。
// 因此：
//   a) target 为实例内子视图且 poolByteOffset = instanceBaseByteOffset 时，传同一 instanceBaseByteOffset：
//      viewByteOffset = entry 局部字节偏移（精确命中实例视图元素），dirtyRanges 为 [instanceBaseByteOffset+offset, ...)；
//   b) target 为独立单实例数组时传默认 instanceBaseByteOffset = 0：viewByteOffset 与 dirtyRanges 均为实例内局部字节偏移
//      （对齐 docs/02 §7.2 约定，跨 f32/u32 物理缓冲分别收集 dirty 后由外层加各自缓冲基址再 mergeDirtyRanges）。
export function materializeStateOps(templateState, instanceBaseByteOffset = 0) {
  if (!templateState || typeof templateState !== 'object') {
    throw new TypeError('materializeStateOps: templateState must be a state descriptor object');
  }
  if (!Number.isInteger(instanceBaseByteOffset) || instanceBaseByteOffset < 0 || !Number.isSafeInteger(instanceBaseByteOffset)) {
    throw new RangeError(`materializeStateOps: instanceBaseByteOffset must be a non-negative safe integer, got ${instanceBaseByteOffset}`);
  }
  const ops = templateState.ops;
  if (!Array.isArray(ops)) throw new TypeError('materializeStateOps: templateState.ops must be an array');
  if (instanceBaseByteOffset === 0) return ops;
  if (ops.length === 0) return EMPTY_FROZEN_OPS;

  if (Array.isArray(templateState.entries)) {
    return Object.freeze([
      Object.freeze({
        op: APPLY_STATE_PATCH,
        instanceByteOffset: instanceBaseByteOffset,
        baseByteOffset: instanceBaseByteOffset,
        patches: templateState.entries,
      }),
    ]);
  }

  const rebaseOffset = (value, opLabel) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`materializeStateOps: ${opLabel} byte offset must be a non-negative finite number, got ${value}`);
    }
    const rebased = instanceBaseByteOffset + value;
    if (!Number.isSafeInteger(rebased)) {
      throw new RangeError(`materializeStateOps: ${opLabel} rebased byte offset ${rebased} is not a safe integer`);
    }
    return rebased;
  };

  return ops.map((op, opIndex) => {
    const opLabel = `ops[${opIndex}]`;
    if (Array.isArray(op)) {
      if (op[0] === APPLY_STATE_PATCH) {
        const tableLike = (v) => v != null && typeof v[Symbol.iterator] === 'function';
        if (tableLike(op[1])) return [op[0], instanceBaseByteOffset, op[1]];
        if (!tableLike(op[2])) throw new TypeError(`materializeStateOps: ${opLabel} APPLY_STATE_PATCH requires a patch table`);
        return [op[0], rebaseOffset(op[1] === undefined ? 0 : op[1], opLabel), op[2]];
      }
      return [op[0], rebaseOffset(op[1], opLabel), op[2]];
    }
    if (op.op === APPLY_STATE_PATCH) {
      const oldBase = op.instanceByteOffset !== undefined ? op.instanceByteOffset : (op.baseByteOffset === undefined ? 0 : op.baseByteOffset);
      const rebased = rebaseOffset(oldBase, opLabel);
      return { ...op, instanceByteOffset: rebased, baseByteOffset: rebased };
    }
    const oldOffset = op.byteOffset !== undefined ? op.byteOffset : op.offset;
    if (oldOffset !== undefined) return { ...op, byteOffset: rebaseOffset(oldOffset, opLabel) };
    return { ...op };
  });
}

export { EXPECTED_SCHEMA_HASH };
