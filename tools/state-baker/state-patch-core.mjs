import { PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';
import {
  DIRTY_CLASS,
  DIRTY_CLASS_ALL,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_OP_STRIDE,
  TARGET_TYPE_BYTES,
} from '../../src/ir-loader/format.mjs';
import { readF32, readI32, readU16, readU32 } from '../../src/ir/bytes.mjs';
import {
  FIELD_DESCRIPTORS,
  DEFAULT_SUPPORTED_FIELD_KEYS,
  CSS_PROPERTIES_SAMPLED,
  POOL_FOR_VALUE_TYPE,
  BPE_FOR_VALUE_TYPE,
  VEC_FIELDS,
  VEC_INSTANCE_STRIDE,
  FIELD_PLAN_OFFSETS,
  canonicalFieldKey,
  lookupFieldDescriptor,
  dirtyMaskFromSpec,
  canonicalizeFieldDict,
  shorthandLonghands,
  expandShorthandValue,
  expandMutableFieldNames,
  pickCssValue,
  defaultValueForField,
  createEmptyInstanceBlock,
  normalizeBlockViews,
  encodeFieldsToEntries,
  writeEntriesIntoBlock,
  decodeEntriesToFieldValues,
  decodeBlockToFieldValues,
  validatePatchEntry,
  validatePatchEntries,
  valuesClose,
  roundF32,
  parseCssColor,
  parseLengthPx,
  isLengthValue,
  parseCssMatrix,
  computeAboutOrigin2D,
  resolveTransformOrigin,
  normalizeFieldValueForCompare,
  canonicalizeCssFieldsForComparison,
  childColorByteOffset,
  encodeChildColorEntries,
  readChildColorFromBlock,
} from './field-plan.mjs';

export {
  PATCH_VALUE_TYPES,
  DIRTY_CLASS,
  DIRTY_CLASS_ALL,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  STATE_PATCH_DIR_STRIDE,
  STATE_PATCH_OP_STRIDE,
  TARGET_TYPE_BYTES,
  FIELD_DESCRIPTORS,
  DEFAULT_SUPPORTED_FIELD_KEYS,
  CSS_PROPERTIES_SAMPLED,
  POOL_FOR_VALUE_TYPE,
  BPE_FOR_VALUE_TYPE,
  VEC_FIELDS,
  VEC_INSTANCE_STRIDE,
  FIELD_PLAN_OFFSETS,
  canonicalFieldKey,
  lookupFieldDescriptor,
  dirtyMaskFromSpec,
  createEmptyInstanceBlock,
  encodeFieldsToEntries,
  decodeEntriesToFieldValues,
  decodeBlockToFieldValues,
  validatePatchEntries,
  writeEntriesIntoBlock,
  valuesClose,
  roundF32,
  parseCssColor,
  parseLengthPx,
  isLengthValue,
  parseCssMatrix,
  computeAboutOrigin2D,
  resolveTransformOrigin,
  normalizeFieldValueForCompare,
  canonicalizeCssFieldsForComparison,
  childColorByteOffset,
  encodeChildColorEntries,
  readChildColorFromBlock,
};

export const DIRTY_BITS = Object.freeze({ LAYOUT: 1, GEOM: 2, FIELD: 4 });
export const VALUE_TYPE = Object.freeze({ F32: 1, U32: 2, I32: 3, U16: 4, U8: 5, I16: 6 });
export const VALUE_TYPE_NAME = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'i32', 4: 'u16', 5: 'u8', 6: 'i16' });
export const POOL_FOR_VALUE = POOL_FOR_VALUE_TYPE;

export function normalizeValueTypeCode(valueType) {
  if (typeof valueType === 'number') {
    if (!Number.isInteger(valueType) || valueType < 1 || valueType > 6) {
      throw new RangeError(`state-baker: unsupported valueType '${valueType}' (expected integer 1..6 or a known valueType name)`);
    }
    return valueType;
  }
  const map = { f32: 1, u32: 2, i32: 3, u16: 4, u8: 5, i16: 6 };
  const code = map[String(valueType).toLowerCase()];
  if (!code) throw new Error(`state-baker: unsupported valueType '${valueType}'`);
  return code;
}

export function normalizePoolFilter(poolFilter) {
  if (poolFilter === undefined || poolFilter === null || poolFilter === 0) return 0;
  if (typeof poolFilter === 'string') {
    const idx = POOL_NAMES_BY_IDX.indexOf(poolFilter);
    if (idx < 0) {
      throw new RangeError(`applyStatePatch16B: unknown poolFilter '${poolFilter}' (expected 'f32'|'u32'|'u16'|'u8', 0..4, or undefined)`);
    }
    return idx;
  }
  if (Number.isInteger(poolFilter) && poolFilter >= 0 && poolFilter <= 4) return poolFilter;
  throw new RangeError(`applyStatePatch16B: invalid poolFilter ${JSON.stringify(poolFilter)} (expected 'f32'|'u32'|'u16'|'u8', 0..4, or undefined)`);
}

export function poolKeyForValueType(valueType) {
  return POOL_FOR_VALUE_TYPE[normalizeValueTypeCode(valueType)];
}

export function normalizeInstanceBlock(block) {
  return normalizeBlockViews(block);
}

function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : roundF32(value);
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonicalValue(value[k]);
    return out;
  }
  return value;
}

function valuesEqual(a, b) {
  return JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));
}

function canonicalForCompare(key, rawVal, descMap) {
  const desc = descMap.get(key);
  if (!desc) return rawVal;
  return canonicalValue(normalizeFieldValueForCompare(desc, rawVal));
}

function computeDirtyMaskForEntries(entries, mutableKeys, options, descMap) {
  let mask = 0;
  const seenProps = new Set();
  for (const e of entries) seenProps.add(e.sourceProperty);
  for (const k of mutableKeys) {
    if (entries.every((e) => e.sourceProperty !== k)) {
      const desc = descMap.get(k);
      if (desc) seenProps.add(k);
    }
  }
  for (const p of seenProps) {
    const desc = descMap.get(p);
    if (!desc) continue;
    const ov = options.dirtyClassByField && options.dirtyClassByField[p] !== undefined ? options.dirtyClassByField[p] : undefined;
    const spec = ov !== undefined ? dirtyMaskFromSpec(ov) : (desc.dirty !== undefined ? dirtyMaskFromSpec(desc.dirty) : DIRTY_BITS.FIELD);
    mask |= spec;
  }
  return mask & DIRTY_CLASS_ALL;
}

function normalizeCustomDescriptor(raw, fallbackKey) {
  const key = String(raw.key || raw.name || fallbackKey);
  const byteOffset = raw.byteOffset !== undefined ? raw.byteOffset
    : raw.slotByteOffsetInPool !== undefined ? raw.slotByteOffsetInPool : raw.offset;
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`fieldDescriptors entry for '${key}': byteOffset (or slotByteOffsetInPool) must be a non-negative integer, got ${byteOffset}`);
  }
  const valueType = normalizeValueTypeCode(raw.valueType !== undefined ? raw.valueType : 1);
  const pool = raw.pool !== undefined && raw.pool !== null && raw.pool !== '' ? String(raw.pool) : POOL_FOR_VALUE_TYPE[valueType];
  const expectedPool = POOL_FOR_VALUE_TYPE[valueType];
  if (pool !== expectedPool) {
    throw new RangeError(`fieldDescriptors entry for '${key}': pool '${pool}' does not match valueType ${valueType} pool '${expectedPool}'`);
  }
  const bpe = BPE_FOR_VALUE_TYPE[valueType];
  if (byteOffset % bpe !== 0) {
    throw new RangeError(`fieldDescriptors entry for '${key}': byteOffset ${byteOffset} is not ${bpe}-byte aligned for valueType ${valueType}`);
  }
  return {
    key,
    css: Array.from(new Set([key, ...(Array.isArray(raw.css) ? raw.css : (raw.css ? [String(raw.css)] : []))])),
    kind: 'custom',
    byteOffset,
    valueType,
    pool,
    dirty: raw.dirty !== undefined ? dirtyMaskFromSpec(raw.dirty)
      : raw.dirtyClassMask !== undefined ? dirtyMaskFromSpec(raw.dirtyClassMask)
        : DIRTY_BITS.FIELD,
    parse: raw.parse,
    encode: raw.encode,
    defaultValue: raw.defaultValue,
    isCustom: true,
  };
}

export function buildIdempotentStatePatches(baseFields, perStateFields, options = {}) {
  const opts = options || {};
  if (opts.mutableFieldNames !== undefined && opts.mutableFieldNames !== null && !Array.isArray(opts.mutableFieldNames)) {
    throw new TypeError(`buildIdempotentStatePatches: mutableFieldNames must be an array, got ${typeof opts.mutableFieldNames}`);
  }
  if (opts.skippedProperties !== undefined && opts.skippedProperties !== null && !Array.isArray(opts.skippedProperties)) {
    throw new TypeError(`buildIdempotentStatePatches: skippedProperties must be an array, got ${typeof opts.skippedProperties}`);
  }
  if (opts.staticFieldNames !== undefined && opts.staticFieldNames !== null && !Array.isArray(opts.staticFieldNames)) {
    throw new TypeError(`buildIdempotentStatePatches: staticFieldNames must be an array, got ${typeof opts.staticFieldNames}`);
  }
  if (opts.dirtyClassByField !== undefined && opts.dirtyClassByField !== null && (typeof opts.dirtyClassByField !== 'object' || Array.isArray(opts.dirtyClassByField))) {
    throw new TypeError(`buildIdempotentStatePatches: dirtyClassByField must be an object map, got ${typeof opts.dirtyClassByField}`);
  }
  if (opts.childColorTargets !== undefined && opts.childColorTargets !== null && !Array.isArray(opts.childColorTargets)) {
    throw new TypeError(`buildIdempotentStatePatches: childColorTargets must be an array, got ${typeof opts.childColorTargets}`);
  }
  let statesInput;
  if (Array.isArray(perStateFields)) {
    statesInput = perStateFields;
  } else if (perStateFields && typeof perStateFields === 'object' && !(perStateFields instanceof Map)) {
    statesInput = Object.entries(perStateFields).map(([stateKey, val]) => (
      val && typeof val === 'object' && !Array.isArray(val) && (val.fields !== undefined || val.stateKey !== undefined)
        ? { stateKey, ...val }
        : { stateKey, fields: val }
    ));
  } else {
    throw new TypeError('buildIdempotentStatePatches: perStateFields must be an array of state records or a plain object map keyed by stateKey');
  }

  const descMap = new Map(FIELD_DESCRIPTORS.map((d) => [d.key, d]));
  const customLookupMap = new Map();
  const extraDescriptors = [];

  const registerCustomDescriptor = (raw, fallbackKey) => {
    if (!raw || typeof raw !== 'object') return;
    const key = String(raw.key || raw.name || fallbackKey || '');
    if (!key) return;
    const d = normalizeCustomDescriptor(raw, key);
    if (d.key !== key && FIELD_DESCRIPTORS.some((b) => b.key === key)) {
      throw new RangeError(`fieldDescriptors entry for '${key}': builtin field '${key}' must be overridden under its own key`);
    }
    for (const alias of d.css) {
      if (alias === d.key) continue;
      const owner = FIELD_DESCRIPTORS.find((b) => b.key === alias || (b.css || []).includes(alias));
      if (owner && owner.key !== d.key) {
        throw new RangeError(`fieldDescriptors entry for '${d.key}': css alias '${alias}' already belongs to builtin field '${owner.key}'`);
      }
    }
    descMap.set(d.key, d);
    customLookupMap.set(d.key, d.key);
    customLookupMap.set(String(key), d.key);
    for (const c of d.css) { customLookupMap.set(c, d.key); customLookupMap.set(String(c).toLowerCase(), d.key); }
    const existingIdx = extraDescriptors.findIndex((x) => x.key === d.key);
    if (existingIdx >= 0) extraDescriptors[existingIdx] = d;
    else extraDescriptors.push(d);
  };

  const registerDescriptorInput = (src) => {
    if (!src) return;
    if (Array.isArray(src)) { for (const item of src) registerCustomDescriptor(item, ''); return; }
    if (src instanceof Map) {
      for (const [k, v] of src.entries()) registerCustomDescriptor(v, k);
      return;
    }
    if (typeof src === 'object') {
      if (src.byteOffset !== undefined || src.slotByteOffsetInPool !== undefined || src.offset !== undefined || src.key !== undefined) {
        registerCustomDescriptor(src, '');
      } else {
        for (const [k, v] of Object.entries(src)) registerCustomDescriptor(v, k);
      }
    }
  };
  registerDescriptorInput(opts.fieldDescriptors);
  registerDescriptorInput(opts.extraFieldDescriptors);

  const baseCanonical = canonicalizeFieldDict(baseFields || {}, customLookupMap);

  const states = statesInput.map((s, idx) => {
    const rec = s && typeof s === 'object' && (s.fields !== undefined || s.stateKey !== undefined || s.stateId !== undefined) ? s : { fields: s };
    const fields = canonicalizeFieldDict(rec.fields || {}, customLookupMap);
    const stateKey = rec.stateKey !== undefined ? String(rec.stateKey) : `state-${idx}`;
    const stateId = rec.stateId !== undefined ? Number(rec.stateId) : idx;
    if (!Number.isInteger(stateId) || stateId < 0 || stateId > 0xffffffff) {
      throw new RangeError(`buildIdempotentStatePatches: invalid stateId ${stateId}`);
    }
    return { stateKey, stateId, fields, raw: rec };
  });

  const seenIds = new Set();
  for (const st of states) {
    if (seenIds.has(st.stateId)) throw new Error(`buildIdempotentStatePatches: duplicate stateId ${st.stateId}`);
    seenIds.add(st.stateId);
  }
  if (states.length === 0) {
    throw new RangeError('buildIdempotentStatePatches: at least one state is required (empty state set cannot produce an idempotent patch plan)');
  }

  const context = { ...(opts.context || {}) };
  const baseOrigin = resolveTransformOrigin(baseCanonical, context);
  context.originX = baseOrigin[0];
  context.originY = baseOrigin[1];

  const skipSet = new Set();
  for (const s of opts.skippedProperties || []) {
    skipSet.add(String(s));
    for (const ck of expandMutableFieldNames([s], customLookupMap)) skipSet.add(ck);
  }
  const staticSet = new Set(expandMutableFieldNames(opts.staticFieldNames || [], customLookupMap));
  const explicitMutable = opts.mutableFieldNames ? expandMutableFieldNames(opts.mutableFieldNames, customLookupMap) : null;

  if (explicitMutable) {
    for (const k of explicitMutable) {
      const longhands = shorthandLonghands(k);
      if (longhands) continue;
      if (!descMap.get(k)) {
        throw new Error(`buildIdempotentStatePatches: mutableFieldNames 中的字段 ${k} 无描述映射，请通过 fieldDescriptors 提供 byteOffset/valueType 或修正字段名`);
      }
    }
  }

  const allCandidate = new Set(DEFAULT_SUPPORTED_FIELD_KEYS);
  for (const k of descMap.keys()) allCandidate.add(k);
  for (const k of [...Object.keys(baseCanonical), ...states.flatMap((s) => Object.keys(s.fields))]) {
    const longhands = shorthandLonghands(k);
    if (longhands) { for (const lh of longhands) allCandidate.add(lh); continue; }
    const ck = canonicalFieldKey(k, customLookupMap);
    allCandidate.add(ck || k);
  }

  const mutableKeys = [];
  const excludedFields = [];
  const rawUnmappedKeys = new Set();
  for (const k of Array.from(allCandidate).sort()) {
    if (k === 'transformOrigin') {
      excludedFields.push({ key: k, reason: 'baked into transform Cx/Cy via transform-origin context (auxiliary input, not written as separate field)' });
      continue;
    }
    const desc = descMap.get(k);
    if (skipSet.has(k)) { excludedFields.push({ key: k, reason: 'listed in skippedProperties' }); continue; }
    if (!desc) {
      rawUnmappedKeys.add(k);
      excludedFields.push({ key: k, reason: 'unmapped field key: no field descriptor mapping (provide fieldDescriptors or use a supported CSS field)' });
      continue;
    }
    if (staticSet.has(k)) { excludedFields.push({ key: k, reason: 'listed in staticFieldNames' }); continue; }
    if (explicitMutable && !explicitMutable.has(k)) { excludedFields.push({ key: k, reason: 'not in explicit mutableFieldNames' }); continue; }

    const lookupNames = [desc.key, ...(desc.css || [])];
    const baseValRaw = pickCssValue(baseCanonical, lookupNames);
    const descDefault = desc.defaultValue !== undefined ? desc.defaultValue : defaultValueForField(desc);
    const baseVal = baseValRaw !== undefined ? baseValRaw : descDefault;
    if (baseVal === undefined || baseVal === null) {
      excludedFields.push({ key: k, reason: 'mutable candidate has no base value and no defaultValue; provide base value or descriptor defaultValue' });
      continue;
    }
    let varies = false;
    for (const st of states) {
      const svRaw = pickCssValue(st.fields, lookupNames);
      const sv = svRaw !== undefined ? svRaw : baseVal;
      if (!valuesEqual(canonicalForCompare(k, sv, descMap), canonicalForCompare(k, baseVal, descMap))) {
        varies = true;
        break;
      }
    }
    if (k === 'transform' && explicitMutable && !explicitMutable.has(k)) {
      // Explicit mutable set excludes transform: origin variation alone must
      // not reintroduce it (handled by the explicitMutable branch above).
    } else if (k === 'transform' && !varies && !explicitMutable) {
      // transform-origin is baked into Cx/Cy: origin-only variation still
      // moves this state's transform entries (encoded per-state below).
      const baseOrigin = resolveTransformOrigin(baseCanonical, context);
      for (const st of states) {
        const so = resolveTransformOrigin(st.fields, context);
        const svRaw = pickCssValue(st.fields, lookupNames);
        const sv = svRaw !== undefined ? svRaw : baseVal;
        const m = parseCssMatrix(sv);
        if (Math.abs(so[0] - baseOrigin[0]) > 1e-9 || Math.abs(so[1] - baseOrigin[1]) > 1e-9) {
          const aboutBase = computeAboutOrigin2D(m, baseOrigin[0], baseOrigin[1]);
          const aboutState = computeAboutOrigin2D(m, so[0], so[1]);
          if (!valuesEqual(canonicalValue(aboutBase), canonicalValue(aboutState))) { varies = true; break; }
        }
      }
    }
    if (varies || (explicitMutable && explicitMutable.has(k))) mutableKeys.push(k);
    else excludedFields.push({ key: k, reason: 'static constant across base and all enumerated states' });
  }

  const childTargets = Array.isArray(opts.childColorTargets) ? opts.childColorTargets : [];
  const childMutable = childTargets.map((target) => {
    const selector = target.selector;
    const baseVal = baseFields && baseFields.__children && baseFields.__children[selector] ? baseFields.__children[selector].color : undefined;
    let varies = false;
    for (const st of states) {
      const ch = st.fields && st.fields.__children ? st.fields.__children[selector] : undefined;
      const v = ch && ch.color !== undefined ? ch.color : baseVal;
      if (!valuesEqual(canonicalValue(parseCssColor(String(v || 'rgba(0,0,0,0)'))), canonicalValue(parseCssColor(String(baseVal || 'rgba(0,0,0,0)'))))) {
        varies = true;
        break;
      }
    }
    return { selector, baseColor: baseVal || 'rgba(0, 0, 0, 0)', mutable: varies };
  });
  const mutableChildTargets = childMutable.filter((c) => c.mutable);

  const mutableSet = new Set(mutableKeys);
  // transform-origin is an auxiliary input to transform Cx/Cy encoding: when
  // transform is mutable, carry each state's own origin into its resolved
  // fields so entries are baked about that state's origin.
  const carryOrigin = mutableSet.has('transform');
  const buildStateFields = (stateFields) => {
    const merged = { ...baseCanonical };
    for (const [k, v] of Object.entries(stateFields)) if (mutableSet.has(k)) merged[k] = v;
    if (carryOrigin) {
      const ov = stateFields.transformOrigin !== undefined ? stateFields.transformOrigin
        : stateFields['transform-origin'];
      if (ov !== undefined) merged.transformOrigin = ov;
    }
    for (const k of mutableKeys) {
      const desc = descMap.get(k);
      if (pickCssValue(merged, [desc.key, ...(desc.css || [])]) === undefined) {
        const dv = desc.defaultValue !== undefined ? desc.defaultValue : defaultValueForField(desc);
        if (dv !== undefined) merged[desc.key] = dv;
      }
    }
    return merged;
  };

  const encodeWithChildren = (resolvedFields, childLookup) => {
    const [ox, oy] = resolveTransformOrigin(resolvedFields, context);
    const localCtx = { ...context, originX: ox, originY: oy };
    const entries = encodeFieldsToEntries(resolvedFields, mutableKeys, localCtx, extraDescriptors);
    mutableChildTargets.forEach((ct, idx) => {
      const col = childLookup ? childLookup[ct.selector] : undefined;
      const rgba = parseCssColor(String(col || ct.baseColor));
      for (const ce of encodeChildColorEntries(idx, rgba, `child:${ct.selector}:color`)) entries.push(ce);
    });
    entries.sort((a, b) => (a.pool !== b.pool ? (a.pool < b.pool ? -1 : 1) : a.byteOffset - b.byteOffset));
    return entries;
  };

  const childLookupFor = (rawFieldsObj) => {
    const out = {};
    for (const ct of mutableChildTargets) {
      const ch = rawFieldsObj && rawFieldsObj.__children ? rawFieldsObj.__children[ct.selector] : undefined;
      out[ct.selector] = ch && ch.color !== undefined ? ch.color : ct.baseColor;
    }
    return out;
  };

  const patches = [];
  const compilerPatches = [];

  const assertNoOffsetCollisions = (entries, stateKey) => {
    const seen = new Map();
    for (const e of entries) {
      const ok = `${e.pool}:${e.byteOffset}`;
      const prev = seen.get(ok);
      if (prev !== undefined && prev !== e.fieldKey) {
        throw new Error(`buildIdempotentStatePatches: patch collision in state '${stateKey}': ${prev} and ${e.fieldKey} both write ${ok} (valueType ${e.valueType}); field plan offsets overlap — adjust fieldDescriptors / childColorTargets`);
      }
      seen.set(ok, e.fieldKey);
    }
  };

  for (const st of states) {
    const resolvedFields = buildStateFields(st.fields);
    const entries = encodeWithChildren(resolvedFields, childLookupFor(st.fields));
    assertNoOffsetCollisions(entries, st.stateKey);
    let dirtyClassMask = computeDirtyMaskForEntries(entries, mutableKeys, opts, descMap);
    if (mutableChildTargets.length > 0) dirtyClassMask |= DIRTY_BITS.FIELD;
    const flagsAndTransitionSpec = opts.flagsAndTransitionSpec !== undefined
      ? Number(opts.flagsAndTransitionSpec) >>> 0
      : (opts.transitionSpecId !== undefined ? Number(opts.transitionSpecId) >>> 0 : 0);

    const byPool = { f32: [], u32: [], u16: [], u8: [] };
    for (const e of entries) byPool[e.pool].push({ fieldKey: e.fieldKey, byteOffset: e.byteOffset, valueType: e.valueType, value: e.value });

    patches.push({
      stateKey: st.stateKey,
      stateId: st.stateId,
      dirtyClassMask,
      flagsAndTransitionSpec,
      entries: entries.map((e) => ({ fieldKey: e.fieldKey, sourceProperty: e.sourceProperty, pool: e.pool, byteOffset: e.byteOffset, valueType: e.valueType, value: e.value })),
      byPool,
      resolvedFields,
    });

    compilerPatches.push({
      stateId: st.stateId,
      dirtyClassMask,
      flagsAndTransitionSpec,
      patches: entries.map((e) => [e.byteOffset, e.valueType, e.value]),
    });
  }

  let defaultInstanceBlock;
  if (opts.defaultInstanceBlock) {
    defaultInstanceBlock = normalizeBlockViews(opts.defaultInstanceBlock);
  } else {
    const baseResolved = buildStateFields(baseCanonical);
    const [box, boy] = resolveTransformOrigin(baseResolved, context);
    const defaultBlockKeys = Array.from(new Set([...DEFAULT_SUPPORTED_FIELD_KEYS, ...extraDescriptors.map((d) => d.key)])).filter((k) => !skipSet.has(k) && k !== 'transformOrigin' && descMap.has(k));
    const baseAllEntries = encodeFieldsToEntries(baseResolved, defaultBlockKeys, { ...context, originX: box, originY: boy }, extraDescriptors);
    assertNoOffsetCollisions(baseAllEntries, '<defaultInstanceBlock>');
    mutableChildTargets.forEach((ct, idx) => {
      for (const ce of encodeChildColorEntries(idx, parseCssColor(ct.baseColor), `child:${ct.selector}:color`)) baseAllEntries.push(ce);
    });
    const rawBlock = createEmptyInstanceBlock();
    let needF32Bytes = mutableChildTargets.length > 0 ? childColorByteOffset(mutableChildTargets.length) : 0;
    for (const e of baseAllEntries) {
      if ((e.pool || POOL_FOR_VALUE_TYPE[e.valueType]) === 'f32') needF32Bytes = Math.max(needF32Bytes, e.byteOffset + BPE_FOR_VALUE_TYPE[e.valueType]);
    }
    if (rawBlock.f32.byteLength < needF32Bytes) {
      const grown = new Float32Array(Math.ceil(needF32Bytes / 4));
      grown.set(rawBlock.f32);
      rawBlock.f32 = grown;
    }
    defaultInstanceBlock = writeEntriesIntoBlock(rawBlock, baseAllEntries);
  }

  return {
    mode: 'fieldPlan',
    context,
    mutableFieldNames: mutableKeys,
    excludedRawFieldCount: excludedFields.filter((e) => e.reason.startsWith('unmapped field key')).length,
    mutableChildTargets: mutableChildTargets.map((ct, index) => ({ ...ct, childIndex: index })),
    childMutable,
    excludedFields,
    defaultInstanceBlock,
    patches,
    compilerPatches,
  };
}

export function toCompilerStateSpecList(bakedOrPatches) {
  const list = Array.isArray(bakedOrPatches) ? bakedOrPatches : bakedOrPatches && bakedOrPatches.patches;
  if (!Array.isArray(list)) {
    throw new TypeError('toCompilerStateSpecList: expected a baked result with a patches array or a patches array');
  }
  return list.map((sp, patchIndex) => {
    if (!sp || typeof sp !== 'object' || !Array.isArray(sp.entries)) {
      throw new TypeError(`toCompilerStateSpecList: patches[${patchIndex}] must carry an entries array`);
    }
    return {
      stateId: sp.stateId,
      dirtyClassMask: sp.dirtyClassMask !== undefined ? sp.dirtyClassMask : DIRTY_BITS.FIELD,
      flagsAndTransitionSpec: sp.flagsAndTransitionSpec || 0,
      patches: sp.entries.map((e, entryIndex) => {
        if (!e || typeof e !== 'object') {
          throw new TypeError(`toCompilerStateSpecList: patches[${patchIndex}].entries[${entryIndex}] must be an entry object`);
        }
        if (e.valueType === undefined || e.valueType === null) {
          throw new TypeError(`toCompilerStateSpecList: patches[${patchIndex}].entries[${entryIndex}] is missing valueType (writes fieldKey=${JSON.stringify(e.fieldKey ?? null)})`);
        }
        return [e.byteOffset, e.valueType, e.value];
      }),
    };
  });
}

export function buildAir1CompilerInput(baked, options = {}) {
  const opts = options || {};
  const list = toCompilerStateSpecList(baked);
  const norm = normalizeBlockViews(opts.defaultInstanceBlock || baked.defaultInstanceBlock || createEmptyInstanceBlock());
  const spans = { f32: norm.f32.byteLength, u32: norm.u32.byteLength, u16: norm.u16.byteLength, u8: norm.u8.byteLength };
  for (const sp of list) {
    for (const [off, vt] of sp.patches) {
      const pool = POOL_FOR_VALUE_TYPE[vt];
      const end = off + BPE_FOR_VALUE_TYPE[vt];
      if (end > spans[pool]) spans[pool] = end;
    }
  }
  const f32Out = new Float32Array(spans.f32 / 4); f32Out.set(norm.f32);
  const u32Out = new Uint32Array(spans.u32 / 4); u32Out.set(norm.u32);
  const u16Out = new Uint16Array(spans.u16 / 2); u16Out.set(norm.u16);
  const u8Out = new Uint8Array(spans.u8); u8Out.set(norm.u8);
  const template = {
    templateSourceId: opts.templateSourceId || 'state-baker/state-patch-core.mjs:1:1',
    defaultBytes: { f32: Array.from(f32Out), u32: Array.from(u32Out), u16: Array.from(u16Out), u8: Array.from(u8Out) },
    statePatches: list,
    slots: opts.slots || [],
  };
  if (opts.templateKeyU32 !== undefined) template.templateKeyU32 = opts.templateKeyU32;
  if (opts.templateId !== undefined) template.templateId = opts.templateId;
  if (opts.variantKey !== undefined && opts.variantKey !== null) template.variantKey = opts.variantKey;
  if (opts.nodeCount !== undefined) template.nodeCount = opts.nodeCount;
  return { templates: [template], stringsExtra: opts.stringsExtra || [] };
}

export function decodeOpsPoolView(container, sectionType = SEC_STATE_PATCH_OPS) {
  const sec = typeof container.sectionByType === 'function'
    ? container.sectionByType(sectionType)
    : container.sections.find((s) => s.sectionType === sectionType);
  if (!sec) throw new Error(`decodeOpsPoolView: section 0x${sectionType.toString(16)} not found`);
  const bytes = container.viewU8(sec.index);
  return {
    bytes,
    u32: new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4),
    f32: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4),
    byteLength: bytes.byteLength,
    elementStride: sec.elementStride,
    elementCount: sec.elementCount,
  };
}

export function readDirRows(container, sectionType = SEC_STATE_PATCH_DIR) {
  const sec = container.sectionByType(sectionType);
  if (!sec) throw new Error(`readDirRows: section 0x${sectionType.toString(16)} not found`);
  const dirU32 = container.viewU32(sec.index);
  const rows = [];
  for (let i = 0; i < sec.elementCount; i += 1) {
    const b = i * 4;
    rows.push([dirU32[b], dirU32[b + 1], dirU32[b + 2], dirU32[b + 3]]);
  }
  return { dirU32, rows, elementCount: sec.elementCount, elementStride: sec.elementStride };
}

export function decodePatchEntriesAt(opsBytes, startByteOffset, entryCount) {
  if (!Number.isInteger(entryCount) || entryCount < 0) {
    throw new RangeError(`decodePatchEntriesAt: entryCount must be a non-negative integer, got ${entryCount}`);
  }
  if (!Number.isInteger(startByteOffset) || startByteOffset < 0) {
    throw new RangeError(`decodePatchEntriesAt: startByteOffset must be a non-negative integer, got ${startByteOffset}`);
  }
  const byteLength = opsBytes && typeof opsBytes.byteLength === 'number' ? opsBytes.byteLength : 0;
  if (startByteOffset + entryCount * STATE_PATCH_OP_STRIDE > byteLength) {
    throw new RangeError(`decodePatchEntriesAt: entries [${startByteOffset}, ${startByteOffset + entryCount * STATE_PATCH_OP_STRIDE}) exceed ops pool of ${byteLength} bytes`);
  }
  const out = new Array(entryCount);
  let pos = startByteOffset;
  for (let i = 0; i < entryCount; i += 1, pos += STATE_PATCH_OP_STRIDE) {
    const off = readU32(opsBytes, pos);
    const vt = readU32(opsBytes, pos + 4);
    let val;
    if (vt === 1) val = readF32(opsBytes, pos + 8);
    else if (vt === 2) val = readU32(opsBytes, pos + 8);
    else if (vt === 3) val = readI32(opsBytes, pos + 8);
    else if (vt === 4) val = readU16(opsBytes, pos + 8);
    else if (vt === 5) val = opsBytes[pos + 8];
    else if (vt === 6) {
      const raw = readU16(opsBytes, pos + 8);
      val = raw >= 0x8000 ? raw - 0x10000 : raw;
    } else throw new Error(`decodePatchEntriesAt: unsupported valueType ${vt} at byte ${pos}`);
    out[i] = [off, vt, val];
  }
  return out;
}

const sharedTuplePool = [];

export function createHotPathWorkspace(maxEntries = 256) {
  const pool = new Array(Math.max(1, maxEntries));
  for (let i = 0; i < pool.length; i += 1) pool[i] = [0, 0];
  const dirtyRanges = [];
  return { pool, tuplePool: pool, dirtyRanges, poolCursor: 0, inBatch: false };
}

function ensureScratchCapacity(workspace, neededEntries) {
  const neededWords = neededEntries * 4;
  if (!workspace.scratchU32 || !workspace.scratchF32 || workspace.scratchU32.length < neededWords) {
    const prevWords = workspace.scratchU32 ? workspace.scratchU32.length : 0;
    const newWords = Math.max(prevWords * 2, neededWords, 32);
    const nextU32 = new Uint32Array(newWords);
    const nextF32 = new Float32Array(newWords);
    if (workspace.scratchU32) nextU32.set(workspace.scratchU32);
    if (workspace.scratchF32) nextF32.set(workspace.scratchF32);
    workspace.scratchU32 = nextU32;
    workspace.scratchF32 = nextF32;
    workspace.scratchCapacity = neededEntries;
  }
}

export function applyStatePatch16BByPool(target, entryU32, entryF32, dirU32, patchIndex, dirtyRanges, workspace) {
  const ws = workspace || createWorkspaceWithScratch(256);
  if (!dirtyRanges) throw new TypeError('applyStatePatch16BByPool requires a preallocated dirtyRanges array');
  validateDirtyRanges(dirtyRanges);
  validateWorkspaceTuples(ws);
  if (!target || typeof target !== 'object') throw new TypeError('applyStatePatch16B: target must be an object of typed array views');
  validatePoolByteOffset(target);
  if (!(dirU32 instanceof Uint32Array)) throw new TypeError('applyStatePatch16B: entryU32 and dirU32 must be Uint32Array');
  if (!Number.isInteger(patchIndex)) throw new RangeError(`applyStatePatch16B: patchIndex must be an integer, got ${patchIndex}`);
  const db = patchIndex * 4;
  if (db < 0 || db + 4 > dirU32.length) throw new RangeError(`applyStatePatch16B: patchIndex ${patchIndex} out of range`);
  const start = dirU32[db];
  const count = dirU32[db + 1];

  const outerMost = !ws.inBatch;
  // Validate BEFORE touching ws/dirtyRanges so a rejected patch leaves the
  // caller's dirty array and workspace state exactly as they were.
  const normTargetForValidate = {
    f32: target.f32,
    u32: target.u32 || target.i32,
    i32: target.i32 || target.u32,
    u16: target.u16 || target.i16,
    i16: target.i16 || target.u16,
    u8: target.u8,
    poolByteOffset: target.poolByteOffset,
  };
  validateStatePatch16B(normTargetForValidate, entryU32, dirU32, patchIndex);
  validateEntryF32(entryU32, entryF32, dirU32, patchIndex);
  ensureScratchCapacity(ws, count);
  if (outerMost) { ws.inBatch = true; ws.poolCursor = 0; dirtyRanges.length = 0; }

  const runPool = (poolCode, poolTarget) => {
    if (!poolTarget) return;
    const sU32 = ws.scratchU32;
    const sF32 = ws.scratchF32;
    let n = 0;
    for (let i = 0, w = start >> 2; i < count; i += 1, w += 4) {
      const vt = entryU32[w + 1];
      if (vt !== poolCode) continue;
      sU32[n] = entryU32[w];
      sU32[n + 1] = vt;
      sU32[n + 2] = entryU32[w + 2];
      sU32[n + 3] = entryU32[w + 3];
      sF32[n + 2] = entryF32 ? entryF32[w + 2] : 0;
      n += 4;
    }
    if (n === 0) return;
    const sDir = ws.scratchDir || (ws.scratchDir = new Uint32Array(4));
    sDir[0] = 0; sDir[1] = n / 4; sDir[2] = 0; sDir[3] = 0;
    applyStatePatch16BInner(poolTarget, sU32, sF32, sDir, 0, dirtyRanges, ws);
  };

  try {
    const normTarget = normTargetForValidate;
    runPool(1, target.f32 ? { f32: target.f32, poolByteOffset: target.poolByteOffset || 0 } : null);
    runPool(2, (target.u32 || target.i32) ? { u32: target.u32 || target.i32, i32: target.i32 || target.u32, poolByteOffset: target.poolByteOffset || 0 } : null);
    runPool(3, (target.i32 || target.u32) ? { i32: target.i32 || target.u32, u32: target.u32 || target.i32, poolByteOffset: target.poolByteOffset || 0 } : null);
    runPool(4, (target.u16 || target.i16) ? { u16: target.u16 || target.i16, poolByteOffset: target.poolByteOffset || 0 } : null);
    runPool(6, (target.i16 || target.u16) ? { i16: target.i16 || target.u16, poolByteOffset: target.poolByteOffset || 0 } : null);
    runPool(5, target.u8 ? { u8: target.u8, poolByteOffset: target.poolByteOffset || 0 } : null);
    return dirtyRanges;
  } finally {
    if (outerMost) ws.inBatch = false;
  }
}

export function createWorkspaceWithScratch(maxEntries = 256) {
  const ws = createHotPathWorkspace(maxEntries);
  ws.scratchU32 = new Uint32Array(maxEntries * 4);
  ws.scratchF32 = new Float32Array(maxEntries * 4);
  ws.scratchDir = new Uint32Array(4);
  ws.scratchCapacity = maxEntries;
  return ws;
}

const POOL_IDX_BY_VT = Int8Array.from([0, 1, 2, 2, 3, 4, 3]);
const POOL_NAMES_BY_IDX = [null, 'f32', 'u32', 'u16', 'u8'];

export function beginBatch(workspace, dirtyRanges) {
  if (!workspace) throw new TypeError('beginBatch: workspace is required');
  validateDirtyRanges(dirtyRanges);
  validateWorkspaceTuples(workspace);
  if (!workspace.tuplePool && workspace.pool) workspace.tuplePool = workspace.pool;
  if (!workspace.tuplePool) workspace.tuplePool = [];
  workspace.batchDepth = (workspace.batchDepth || 0) + 1;
  if (workspace.batchDepth === 1) {
    workspace.inBatch = true;
    workspace.poolCursor = 0;
    if (dirtyRanges) dirtyRanges.length = 0;
  }
  return workspace;
}

export function endBatch(workspace) {
  if (!workspace) throw new TypeError('endBatch: workspace is required');
  if (!workspace.batchDepth) {
    throw new Error('endBatch: no matching beginBatch (batchDepth is already 0)');
  }
  workspace.batchDepth -= 1;
  if (workspace.batchDepth === 0) workspace.inBatch = false;
}

function validateEntryF32(entryU32, entryF32, dirU32, patchIndex) {
  if (entryF32 === null || entryF32 === undefined) return;
  if (!(entryF32 instanceof Float32Array)) {
    throw new TypeError('applyStatePatch16B: entryF32 must be a Float32Array (same length as entryU32) or null');
  }
  if (entryF32.length !== entryU32.length) {
    throw new RangeError(`applyStatePatch16B: entryF32 length ${entryF32.length} does not match entryU32 length ${entryU32.length}`);
  }
  if (!dirU32 || !(dirU32 instanceof Uint32Array) || !Number.isInteger(patchIndex)) return;
  const db = patchIndex * 4;
  if (db < 0 || db + 4 > dirU32.length) return;
  const startByte = dirU32[db];
  const count = dirU32[db + 1];
  for (let i = 0; i < count; i += 1) {
    const w = (startByte >> 2) + i * 4;
    if (w + 2 >= entryU32.length) break;
    if (entryU32[w + 1] !== 1) continue;
    const v = entryF32[w + 2];
    if (!Number.isFinite(v)) {
      throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entry ${i} f32 value must be finite, got ${v}`);
    }
  }
}

function validatePoolByteOffset(target) {
  const poolByteOffset = target.poolByteOffset;
  if (poolByteOffset === undefined) return 0;
  if (!Number.isInteger(poolByteOffset) || poolByteOffset < 0) {
    throw new RangeError(`applyStatePatch16B: target.poolByteOffset must be a non-negative integer, got ${poolByteOffset}`);
  }
  return poolByteOffset;
}

function validateDirtyRanges(dirtyRanges) {
  if (dirtyRanges === null || dirtyRanges === undefined) return;
  if (!Array.isArray(dirtyRanges)) {
    throw new TypeError(`applyStatePatch16B: dirtyRanges must be an array when provided, got ${typeof dirtyRanges}`);
  }
}

function validateWorkspaceTuples(workspace) {
  if (!workspace) return;
  const pool = workspace.tuplePool || workspace.pool;
  if (pool !== undefined && pool !== null && !Array.isArray(pool)) {
    throw new TypeError('applyStatePatch16B: workspace tuplePool/pool must be an array when provided');
  }
  const cursor = workspace.poolCursor;
  if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 0)) {
    throw new RangeError(`applyStatePatch16B: workspace.poolCursor must be a non-negative integer, got ${cursor}`);
  }
}

export function applyStatePatch16B(target, entryU32, entryF32, dirU32, patchIndex, dirtyRanges, workspace, poolFilterOrOptions) {
  const opts = (poolFilterOrOptions && typeof poolFilterOrOptions === 'object' && !Array.isArray(poolFilterOrOptions))
    ? poolFilterOrOptions
    : { poolFilter: poolFilterOrOptions };
  // Strict poolFilter (throws on unknown values) resolved BEFORE any
  // workspace/dirty mutation, so a rejected call is side-effect free.
  const filterIdx = normalizePoolFilter(opts.poolFilter);
  validateDirtyRanges(dirtyRanges);
  validateWorkspaceTuples(workspace);
  // Full pre-validation up front: a rejected patch must leave the target,
  // the caller's dirtyRanges and the workspace exactly as they were.
  validateStatePatch16B(target, entryU32, dirU32, patchIndex, filterIdx);
  validateEntryF32(entryU32, entryF32, dirU32, patchIndex);
  const accumulate = opts.accumulateDirty === true || (workspace && workspace.inBatch === true) || (workspace && workspace.batchDepth > 0);
  if (workspace) {
    if (!workspace.tuplePool && workspace.pool) workspace.tuplePool = workspace.pool;
    if (!workspace.tuplePool) workspace.tuplePool = [];
    if (!accumulate) {
      workspace.poolCursor = 0;
      if (dirtyRanges) dirtyRanges.length = 0;
    }
  }
  return applyStatePatch16BInner(target, entryU32, entryF32, dirU32, patchIndex, dirtyRanges, workspace, filterIdx);
}

const HOT_POOL_SIZES = Object.freeze([0, 4, 4, 4, 2, 1, 2]);
const HOT_POOL_VIEW = Object.freeze([null, 'f32', 'u32', 'u32', 'u16', 'u8', 'u16']);

export function validateStatePatch16B(target, entryU32, dirU32, patchIndex, poolFilter) {
  if (!target || typeof target !== 'object') throw new TypeError('applyStatePatch16B: target must be an object of typed array views');
  validatePoolByteOffset(target);
  if (!(entryU32 instanceof Uint32Array) || !(dirU32 instanceof Uint32Array)) {
    throw new TypeError('applyStatePatch16B: entryU32 and dirU32 must be Uint32Array');
  }
  if (!Number.isInteger(patchIndex)) throw new RangeError(`applyStatePatch16B: patchIndex must be an integer, got ${patchIndex}`);
  const db = patchIndex * 4;
  if (db < 0 || db + 4 > dirU32.length) throw new RangeError(`applyStatePatch16B: patchIndex ${patchIndex} out of range`);
  const startByte = dirU32[db];
  const count = dirU32[db + 1];
  if (startByte % 16 !== 0) {
    throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entryOffsetInOpsPool ${startByte} is not 16-byte aligned`);
  }
  const endWord = (startByte >> 2) + count * 4;
  if (endWord > entryU32.length) {
    throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entries [${startByte}, ${startByte + count * 16}) exceed ops pool of ${entryU32.byteLength} bytes`);
  }
  const filterIdx = normalizePoolFilter(poolFilter);
  const views = {
    f32: target.f32,
    u32: target.u32 || target.i32,
    u16: target.u16 || target.i16,
    u8: target.u8,
  };
  for (let i = 0; i < count; i += 1) {
    const w = (startByte >> 2) + i * 4;
    const off = entryU32[w];
    const vt = entryU32[w + 1];
    if (vt < 1 || vt > 6) {
      throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entry ${i} has unsupported valueType ${vt}`);
    }
    if (filterIdx > 0 && POOL_IDX_BY_VT[vt] !== filterIdx) continue;
    const size = HOT_POOL_SIZES[vt];
    if (off % size !== 0) {
      throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entry ${i} byteOffset ${off} is not ${size}-byte aligned for valueType ${vt}`);
    }
    const viewName = HOT_POOL_VIEW[vt];
    const view = views[viewName];
    if (!view) {
      throw new TypeError(`applyStatePatch16B: patch ${patchIndex} entry ${i} requires target.${viewName} view`);
    }
    if (off + size > view.byteLength) {
      throw new RangeError(`applyStatePatch16B: patch ${patchIndex} entry ${i} ${viewName}@${off} (type ${vt}) out of bounds of ${view.byteLength} bytes`);
    }
  }
  return { startByte, count };
}

function applyStatePatch16BInner(target, entryU32, entryF32, dirU32, patchIndex, dirtyRanges, workspace, poolFilter) {
  if (!target || typeof target !== 'object') throw new TypeError('applyStatePatch16B: target must be an object of typed array views');
  if (!(entryU32 instanceof Uint32Array) || !(dirU32 instanceof Uint32Array)) {
    throw new TypeError('applyStatePatch16B: entryU32 and dirU32 must be Uint32Array');
  }
  validateDirtyRanges(dirtyRanges);
  validateWorkspaceTuples(workspace);
  const filterIdx = normalizePoolFilter(poolFilter);
  const f32Src = entryF32 || new Float32Array(entryU32.buffer, entryU32.byteOffset, entryU32.length);
  const db = patchIndex * 4;
  if (db < 0 || db + 4 > dirU32.length) throw new RangeError(`applyStatePatch16B: patchIndex ${patchIndex} out of range`);
  const { startByte, count } = validateStatePatch16B(target, entryU32, dirU32, patchIndex, poolFilter);
  validateEntryF32(entryU32, entryF32, dirU32, patchIndex);
  const f32 = target.f32;
  const u32 = target.u32;
  const i32 = target.i32;
  const u16 = target.u16;
  const u8 = target.u8;
  const poolBase = validatePoolByteOffset(target);
  const tuplePool = (workspace && (workspace.tuplePool || workspace.pool)) || sharedTuplePool;
  if (tuplePool !== sharedTuplePool && dirtyRanges) {
    for (let ti = 0; ti < tuplePool.length; ti += 1) {
      const t = tuplePool[ti];
      if (!Array.isArray(t) || t.length < 2) {
        throw new TypeError(`applyStatePatch16B: workspace tuplePool[${ti}] must be a [start, end] array tuple`);
      }
    }
  }
  let cursor = workspace ? (workspace.poolCursor || 0) : 0;
  let dLen = dirtyRanges ? dirtyRanges.length : 0;

  for (let i = 0, w = startByte >> 2; i < count; i += 1, w += 4) {
    const off = entryU32[w];
    const vt = entryU32[w + 1];
    if (filterIdx > 0 && POOL_IDX_BY_VT[vt] !== filterIdx) continue;
    let size;
    if (vt === 1) {
      f32[off >> 2] = f32Src[w + 2];
      size = 4;
    } else if (vt === 2) {
      u32[off >> 2] = entryU32[w + 2];
      size = 4;
    } else if (vt === 3) {
      const v = entryU32[w + 2] | 0;
      if (i32) i32[off >> 2] = v; else u32[off >> 2] = v >>> 0;
      size = 4;
    } else if (vt === 4) {
      u16[off >> 1] = entryU32[w + 2] & 0xffff;
      size = 2;
    } else if (vt === 5) {
      u8[off] = entryU32[w + 2] & 0xff;
      size = 1;
    } else if (vt === 6) {
      const raw = entryU32[w + 2] & 0xffff;
      if (target.i16) target.i16[off >> 1] = raw >= 0x8000 ? raw - 0x10000 : raw;
      else u16[off >> 1] = raw;
      size = 2;
    } else {
      throw new Error(`applyStatePatch16B: unsupported valueType ${vt}`);
    }

    if (dirtyRanges) {
      const s = poolBase + off;
      const e = s + size;
      if (dLen === 0) {
        while (tuplePool.length <= cursor) tuplePool.push([0, 0]);
        const tup = tuplePool[cursor];
        tup[0] = s;
        tup[1] = e;
        cursor += 1;
        dirtyRanges.push(tup);
        dLen = 1;
      } else {
        const last = dirtyRanges[dLen - 1];
        if (Array.isArray(last)) {
          if (s >= last[0] && s <= last[1]) {
            if (e > last[1]) last[1] = e;
          } else {
            while (tuplePool.length <= cursor) tuplePool.push([0, 0]);
            const tup = tuplePool[cursor];
            tup[0] = s;
            tup[1] = e;
            cursor += 1;
            dirtyRanges.push(tup);
            dLen += 1;
          }
        }
      }
    }
  }
  if (workspace) workspace.poolCursor = cursor;
  return dirtyRanges;
}

export function applyStatePatch16BToBlock(block, entryU32, entryF32, dirU32, patchIndex, workspace) {
  if (workspace) {
    validateWorkspaceTuples(workspace);
    if (workspace.dirtyRanges !== undefined && workspace.dirtyRanges !== null) validateDirtyRanges(workspace.dirtyRanges);
    if (workspace.tuplePool === undefined && workspace.pool) workspace.tuplePool = workspace.pool;
    workspace.poolCursor = 0;
  }
  const norm = normalizeBlockViews(block);
  const i32 = new Int32Array(norm.u32.buffer, norm.u32.byteOffset, norm.u32.length);
  const dirty = workspace ? workspace.dirtyRanges : [];
  if (dirty) dirty.length = 0;
  if (workspace) workspace.inBatch = true;
  try {
    validateStatePatch16B({ f32: norm.f32, u32: norm.u32, u16: norm.u16, u8: norm.u8 }, entryU32, dirU32, patchIndex);
    applyStatePatch16BInner({ f32: norm.f32, u32: norm.u32, i32, u16: norm.u16, u8: norm.u8 }, entryU32, entryF32, dirU32, patchIndex, dirty, workspace);
  } finally {
    if (workspace) workspace.inBatch = false;
  }
  return norm;
}

export function createM14StatePatchRunner(applySlotOpsRef, opsBytes, dirU32) {
  if (typeof applySlotOpsRef !== 'function') throw new TypeError('createM14StatePatchRunner: applySlotOps function is required');
  const rawBytes = opsBytes instanceof Uint8Array ? opsBytes : new Uint8Array(opsBytes.buffer, opsBytes.byteOffset, opsBytes.byteLength);
  const cache = new Map();
  const i32Cache = new WeakMap();

  const getRecord = (patchIndex) => {
    if (cache.has(patchIndex)) return cache.get(patchIndex);
    const db = patchIndex * 4;
    const start = dirU32[db];
    const count = dirU32[db + 1];
    const entries = decodePatchEntriesAt(rawBytes, start, count).map(Object.freeze);
    Object.freeze(entries);
    const ops = entries.length ? [Object.freeze({ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: entries })] : [];
    Object.freeze(ops);
    const poolOps = {};
    for (const p of ['f32', 'u32', 'u16', 'u8']) {
      const list = entries.filter((e) => POOL_FOR_VALUE_TYPE[e[1]] === p);
      poolOps[p] = list.length ? [Object.freeze({ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: Object.freeze(list) })] : Object.freeze([]);
      Object.freeze(poolOps[p]);
    }
    Object.freeze(poolOps);
    const rec = Object.freeze({ entries, ops, poolOps: Object.freeze(poolOps) });
    cache.set(patchIndex, rec);
    return rec;
  };

  const i32ViewOf = (u32Arr) => {
    if (!u32Arr) return undefined;
    let iv = i32Cache.get(u32Arr);
    if (!iv || iv.length !== u32Arr.length || iv.byteOffset !== u32Arr.byteOffset) {
      iv = new Int32Array(u32Arr.buffer, u32Arr.byteOffset, u32Arr.length);
      i32Cache.set(u32Arr, iv);
    }
    return iv;
  };

  const getPoolOps = (patchIndex, poolName) => getRecord(patchIndex).poolOps[poolName] || [];

  return {
    entries(patchIndex) { return getRecord(patchIndex).entries; },
    ops(patchIndex) { return getRecord(patchIndex).ops; },
    opsForPool(patchIndex, poolName) { return getPoolOps(patchIndex, poolName); },
    apply(target, patchIndex, dirtyRanges = [], applyOptions = {}) {
      const poolBase = applyOptions.instanceBaseByteOffset !== undefined ? applyOptions.instanceBaseByteOffset : (target.poolByteOffset || 0);
      const poolName = applyOptions.pool || null;
      const baseOps = applyOptions.ops || (poolName ? getPoolOps(patchIndex, poolName) : getRecord(patchIndex).ops);
      const opList = poolBase === 0 ? baseOps : baseOps.map((op) => ({ ...op, instanceByteOffset: poolBase, baseByteOffset: poolBase }));
      // Pre-validate every entry against the real target views (applySlotOps writes
      // incrementally); a rejected patch must leave the target byte-identical.
      const probe = {
        f32: target.f32 || new Float32Array(0),
        u32: target.u32 || new Uint32Array(0),
        u16: target.u16 || new Uint16Array(0),
        u8: target.u8 || new Uint8Array(0),
      };
      const spans = { f32: probe.f32.byteLength, u32: probe.u32.byteLength, u16: probe.u16.byteLength, u8: probe.u8.byteLength };
      for (let oi = 0; oi < opList.length; oi += 1) {
        const op = opList[oi];
        if (op && op.patches) {
          for (let ei = 0; ei < op.patches.length; ei += 1) {
            const [off, vt, val] = op.patches[ei];
            const pool = POOL_FOR_VALUE_TYPE[vt];
            const bpe = BPE_FOR_VALUE_TYPE[vt];
            if (pool === undefined || bpe === undefined) {
              throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} has unsupported valueType ${vt}`);
            }
            if (!Number.isInteger(off) || off < 0) {
              throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} byteOffset must be a non-negative integer, got ${off}`);
            }
            if (off % bpe !== 0) {
              throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} byteOffset ${off} is not ${bpe}-byte aligned for valueType ${vt}`);
            }
            if (off + bpe > spans[pool]) {
              throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} ${pool}@${off} (type ${vt}) out of bounds of ${spans[pool]} bytes`);
            }
            if (vt === 1) {
              if (typeof val !== 'number' || !Number.isFinite(val)) {
                throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} f32 value must be a finite number, got ${val}`);
              }
            } else {
              const ranges = { 2: [0, 0xffffffff], 3: [-0x80000000, 0x7fffffff], 4: [0, 0xffff], 5: [0, 0xff], 6: [-0x8000, 0x7fff] };
              const [lo, hi] = ranges[vt];
              if (!Number.isInteger(val) || val < lo || val > hi) {
                throw new RangeError(`createM14StatePatchRunner.apply: patch ${patchIndex} entry ${ei} value ${val} out of range for valueType ${vt}`);
              }
            }
          }
        }
      }
      const u32View = target.u32 || new Uint32Array(1024);
      applySlotOpsRef({
        f32: target.f32 || new Float32Array(1024),
        u32: u32View,
        i32: target.i32 || i32ViewOf(u32View),
        u16: target.u16 || new Uint16Array(2048),
        u8: target.u8 || new Uint8Array(8192),
        poolByteOffset: poolBase,
      }, opList, dirtyRanges);
      return dirtyRanges;
    },
    applyToBlock(block, patchIndex) {
      const norm = normalizeBlockViews(block);
      this.apply(norm, patchIndex, []);
      return norm;
    },
    applyByPool(block, patchIndex) {
      return this.applyToBlock(block, patchIndex);
    },
  };
}

export function applyBakedPatchToBlock(block, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('applyBakedPatchToBlock: patch must be a baked patch object with an entries array');
  }
  if (!Array.isArray(patch.entries)) {
    throw new TypeError(`applyBakedPatchToBlock: patch.entries must be an array, got ${patch.entries === null ? 'null' : typeof patch.entries}`);
  }
  return writeEntriesIntoBlock(block, patch.entries);
}

export function patchCoveredOffsetKeys(patch) {
  return patch.entries.map((e) => `${e.pool}:${e.byteOffset}`).sort();
}

export function normalizeDirtyToTuples(dirty) {
  return dirty.map((r) => (Array.isArray(r) ? [r[0], r[1]] : [r.start, r.end]));
}

export function mergeSortedTuples(tuples) {
  const sorted = tuples.map((t) => [t[0], t[1]]).sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const out = [];
  for (const [s, e] of sorted) {
    if (e <= s) continue;
    const last = out[out.length - 1];
    if (last && s <= last[1]) { if (e > last[1]) last[1] = e; } else out.push([s, e]);
  }
  return out;
}

export function blocksByteIdentical(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  for (const k of ['f32', 'u32', 'u16', 'u8']) {
    const va = a[k];
    const vb = b[k];
    if (!va || !vb) return false;
    if (va.byteLength !== vb.byteLength) return false;
    const ba = new Uint8Array(va.buffer, va.byteOffset, va.byteLength);
    const bb = new Uint8Array(vb.buffer, vb.byteOffset, vb.byteLength);
    for (let i = 0; i < ba.length; i += 1) if (ba[i] !== bb[i]) return false;
  }
  return true;
}

export function verifyHotPathOracle(options) {
  const { opsBytes, dirU32, patchCount, applySlotOpsRef, makeRandomBlock, rounds = 1000, rng } = options;
  const m14 = createM14StatePatchRunner(applySlotOpsRef, opsBytes, dirU32);
  const u32 = opsBytes instanceof Uint32Array ? opsBytes : new Uint32Array(opsBytes.buffer, opsBytes.byteOffset, opsBytes.byteLength / 4);
  const f32 = new Float32Array(u32.buffer, u32.byteOffset, u32.length);
  const workspace = createWorkspaceWithScratch(1024);
  let compared = 0;
  for (let r = 0; r < rounds; r += 1) {
    const seedBlock = makeRandomBlock(rng, r);
    const poolBase = 0x100000 + r * 0x10000;
    for (let p = 0; p < Math.max(1, patchCount); p += 1) {
      const idx = p;
      const blkA = normalizeBlockViews(seedBlock);
      const blkB = normalizeBlockViews(seedBlock);

      const m14DirtyByPool = { f32: [], u32: [], u16: [], u8: [] };
      const hotDirtyByPool = { f32: [], u32: [], u16: [], u8: [] };
      const poolBases = { f32: poolBase + 0x10000, u32: poolBase + 0x20000, u16: poolBase + 0x30000, u8: poolBase + 0x40000 };

      m14.apply(blkA, idx, m14DirtyByPool.f32, { instanceBaseByteOffset: poolBases.f32, pool: 'f32' });
      m14.apply(blkA, idx, m14DirtyByPool.u32, { instanceBaseByteOffset: poolBases.u32, pool: 'u32' });
      m14.apply(blkA, idx, m14DirtyByPool.u16, { instanceBaseByteOffset: poolBases.u16, pool: 'u16' });
      m14.apply(blkA, idx, m14DirtyByPool.u8, { instanceBaseByteOffset: poolBases.u8, pool: 'u8' });

      workspace.inBatch = true;
      workspace.poolCursor = 0;
      try {
        applyStatePatch16BInner({ f32: blkB.f32, poolByteOffset: poolBases.f32 }, u32, f32, dirU32, idx, hotDirtyByPool.f32, workspace, 'f32');
        applyStatePatch16BInner({ u32: blkB.u32, i32: new Int32Array(blkB.u32.buffer), poolByteOffset: poolBases.u32 }, u32, f32, dirU32, idx, hotDirtyByPool.u32, workspace, 'u32');
        applyStatePatch16BInner({ u16: blkB.u16, poolByteOffset: poolBases.u16 }, u32, f32, dirU32, idx, hotDirtyByPool.u16, workspace, 'u16');
        applyStatePatch16BInner({ u8: blkB.u8, poolByteOffset: poolBases.u8 }, u32, f32, dirU32, idx, hotDirtyByPool.u8, workspace, 'u8');
      } finally {
        workspace.inBatch = false;
      }

      if (!blocksByteIdentical(blkA, blkB)) throw new Error(`verifyHotPathOracle: block byte mismatch at round ${r} patch ${idx}`);

      const normRanges = (list) => mergeSortedTuples(normalizeDirtyToTuples(list));
      for (const poolName of ['f32', 'u32', 'u16', 'u8']) {
        const m1 = normRanges(m14DirtyByPool[poolName]);
        const m2 = normRanges(hotDirtyByPool[poolName]);
        if (JSON.stringify(m1) !== JSON.stringify(m2)) {
          throw new Error(`verifyHotPathOracle: dirty coverage mismatch in ${poolName} at round ${r} patch ${idx}: ${JSON.stringify(m1)} vs ${JSON.stringify(m2)}`);
        }
      }
      compared += 1;
    }
  }
  return { comparedPairs: compared, blocksByteIdentical: true, dirtyCoverageIdentical: true };
}
