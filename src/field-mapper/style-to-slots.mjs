// Compile CSS style deltas / computed styles into M14 applySlotOps operations.
// Pure JS (browser-safe), never mutates caller buffers, never emits NaN/Infinity into slots.

import {
  SET_F32,
  SET_U32,
  SET_I32,
  APPLY_STATE_PATCH,
  SET_VISIBLE,
  PATCH_VALUE_TYPES,
  mergeDirtyRanges,
  applySlotOps,
} from '../ir/slots.mjs';
import {
  VEC_STRIDE_BYTES,
  TEX_STRIDE_BYTES,
  V_RECT,
  T_RECT,
  V_COLOR,
  V_MAT_LINEAR,
  V_MAT_T,
  V_OPACITY,
  T_OPACITY,
  T_TINT,
  V_PRIM_PARAM,
  V_PARAM_ROW,
  V_INSETS,
  V_AUX0,
  V_AUX1,
  V_AUX2,
  TEXT_SLOT_F32_LAYOUT,
  T_FILTER_PARAM_ROW,
  V_R01,
  V_R23,
  V_HR01,
  V_HR23,
  M_ZINDEX,
  VISIBLE_FLAG_BYTE_OFFSET,
  DIRTY_MASK,
  DIRTY_CLASS,
  PRIM_MODE,
  encodePrimParam,
  decodePrimParam,
  getCssFieldDescriptor,
  computeHoleRadii,
  computeComposedTransformSlots,
  encodeZIndex,
  decodeZIndex,
  Z_INDEX_BIAS,
} from './vec-layout.mjs';
import {
  parseColor,
  parseLengthPx,
  parseOpacity,
  normalizeNewlines,
  normalizeCssPropertyName,
  stripImportant,
  splitTopLevel,
  splitTopLevelWords,
  expandQuadTokens,
  parseQuadTokens,
  resolveCssVars,
  CSS_WIDE_KEYWORDS,
} from './values.mjs';
import { packGradientRow, MAX_GRADIENT_STOPS } from './gradient-params.mjs';

export {
  SET_F32,
  SET_U32,
  SET_I32,
  APPLY_STATE_PATCH,
  SET_VISIBLE,
  PATCH_VALUE_TYPES,
  mergeDirtyRanges,
  applySlotOps,
};
export { parseColor, parseLengthPx, parseOpacity };
export { DIRTY_MASK, DIRTY_CLASS, encodeZIndex, decodeZIndex, encodePrimParam, decodePrimParam, Z_INDEX_BIAS };

const VALUE_TYPE_CODE = Object.freeze({
  f32: PATCH_VALUE_TYPES.F32,
  u32: PATCH_VALUE_TYPES.U32,
  i32: PATCH_VALUE_TYPES.I32,
  u16: PATCH_VALUE_TYPES.U16,
  u8: PATCH_VALUE_TYPES.U8,
});

const TYPE_BYTES = Object.freeze({ f32: 4, u32: 4, i32: 4, u16: 2, u8: 1 });

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeInputEntries(input, label) {
  if (input === undefined || input === null) return [];
  if (input instanceof Map) {
    return Array.from(input.entries(), ([property, value]) => ({ property, to: value, hasExplicitFrom: false }));
  }
  if (Array.isArray(input)) {
    return input.map((item, index) => {
      if (Array.isArray(item)) {
        if (item.length === 2) return { property: item[0], to: item[1], hasExplicitFrom: false };
        if (item.length >= 3) return { property: item[0], from: item[1], to: item[2], hasExplicitFrom: true };
        throw new TypeError(`${label}[${index}]: tuple must be [property, to] or [property, from, to]`);
      }
      if (isPlainObject(item)) {
        const property = item.property !== undefined ? item.property : (item.name !== undefined ? item.name : item.key);
        if (typeof property !== 'string') throw new TypeError(`${label}[${index}]: entry requires string 'property'`);
        const hasExplicitFrom = Object.prototype.hasOwnProperty.call(item, 'from') || Object.prototype.hasOwnProperty.call(item, 'oldValue');
        const from = item.from !== undefined ? item.from : item.oldValue;
        const to = Object.prototype.hasOwnProperty.call(item, 'to') ? item.to : item.value;
        return { property, from, to, hasExplicitFrom, important: item.important === true };
      }
      throw new TypeError(`${label}[${index}]: expected object {property, from, to} or tuple`);
    });
  }
  if (isPlainObject(input)) {
    return Object.keys(input).map((property) => ({ property, to: input[property], hasExplicitFrom: false }));
  }
  throw new TypeError(`${label}: expected plain object, array of entries or Map, got ${typeof input}`);
}

function lookupStyleProperty(style, canonicalProp, originalProp) {
  if (!style || typeof style !== 'object') return { found: false, value: undefined };
  const camel = canonicalProp.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase()).replace(/^-([a-z])/, (_, ch) => ch.toUpperCase());
  const candidates = [canonicalProp, originalProp, camel];
  if (originalProp !== camel) candidates.push(originalProp.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase()));
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(style, key) && style[key] !== undefined) {
      return { found: true, value: style[key] };
    }
  }
  if (typeof style.getPropertyValue === 'function' && canonicalProp.startsWith('--') === false) {
    const v = style.getPropertyValue(canonicalProp);
    if (v !== undefined && v !== null && String(v) !== '') return { found: true, value: v };
  }
  return { found: false, value: undefined };
}

function normalizeValueForCompare(value, ctx) {
  if (typeof value !== 'string') return value;
  return stripImportant(value).value.trim();
}

function valuesEquivalent(a, b, descriptor, valueCtx) {
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (Object.is(a, b) || a === b) return true;
  if (typeof a !== typeof b && typeof a !== 'string' && typeof b !== 'string') return false;
  const na = normalizeValueForCompare(a, valueCtx);
  const nb = normalizeValueForCompare(b, valueCtx);
  if (na === nb) return true;
  try {
    if (descriptor && descriptor.kind === 'color') {
      const ca = parseColor(na, valueCtx);
      const cb = parseColor(nb, valueCtx);
      return ca.every((v, i) => Math.abs(v - cb[i]) < 1e-12);
    }
    if (descriptor && (descriptor.kind === 'length' || descriptor.kind === 'layout-length' || descriptor.kind === 'opacity' || descriptor.kind === 'box-extent')) {
      if (descriptor.kind === 'opacity') {
        const oa = parseOpacity(na, valueCtx);
        const ob = parseOpacity(nb, valueCtx);
        return Math.abs(oa - ob) < 1e-12;
      }
      const la = parseLengthPx(na, valueCtx);
      const lb = parseLengthPx(nb, valueCtx);
      return Math.abs(la - lb) < 1e-9;
    }
  } catch {
    return false;
  }
  return false;
}

function validateTypedValue(value, valueType, label) {
  if (valueType === 'f32') {
    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
      throw new RangeError(`${label}: refusing to write non-finite f32 value ${String(value)} into slot`);
    }
    const f = Math.fround(value);
    if (!Number.isFinite(f)) throw new RangeError(`${label}: value ${value} overflows float32`);
    return value;
  }
  if (!Number.isInteger(value)) throw new RangeError(`${label}: expected integer for ${valueType}, got ${String(value)}`);
  if (valueType === 'u32') {
    if (value < 0 || value > 0xffffffff) throw new RangeError(`${label}: u32 out of range: ${value}`);
    return value >>> 0;
  }
  if (valueType === 'i32') {
    if (value < -0x80000000 || value > 0x7fffffff) throw new RangeError(`${label}: i32 out of range: ${value}`);
    return value;
  }
  if (valueType === 'u16') {
    if (value < 0 || value > 0xffff) throw new RangeError(`${label}: u16 out of range: ${value}`);
    return value;
  }
  if (valueType === 'u8') {
    if (value < 0 || value > 0xff) throw new RangeError(`${label}: u8 out of range: ${value}`);
    return value;
  }
  throw new RangeError(`${label}: unsupported valueType '${valueType}'`);
}

function assertWriteByteOffset(byteOffset, valueType, view, label, visibleBpe) {
  // SET_VISIBLE alignment follows the resolved visible element size (1-byte
  // alignment for u8 pools, 2 for u16), matching applySlotOps which aligns by
  // the target view's BYTES_PER_ELEMENT. Non-visible writes align by value type.
  const alignment = view === 'visible'
    ? ((Number.isInteger(visibleBpe) && visibleBpe >= 1) ? visibleBpe : 2)
    : (TYPE_BYTES[valueType] || 4);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % alignment !== 0) {
    throw new RangeError(`${label}: byteOffset must be a non-negative ${alignment}-byte aligned integer, got ${String(byteOffset)}`);
  }
}

function buildOpForWrite(write) {
  const { view, valueType, byteOffset, value } = write;
  if (view === 'visible' || write.opcode === SET_VISIBLE) {
    if (value !== 0 && value !== 1) throw new RangeError(`SET_VISIBLE value must be 0 or 1, got ${value}`);
    assertWriteByteOffset(byteOffset, 'u16', 'visible', `SET_VISIBLE@${String(byteOffset)}`, write.visibleElementBytes);
    return [SET_VISIBLE, byteOffset, value];
  }
  assertWriteByteOffset(byteOffset, valueType, view, `${valueType}@${String(byteOffset)}`);
  if (valueType === 'f32') {
    return [SET_F32, byteOffset, validateTypedValue(value, 'f32', `SET_F32@${byteOffset}`)];
  }
  if (valueType === 'u32') {
    return [SET_U32, byteOffset, validateTypedValue(value, 'u32', `SET_U32@${byteOffset}`)];
  }
  if (valueType === 'i32') {
    return [SET_I32, byteOffset, validateTypedValue(value, 'i32', `SET_I32@${byteOffset}`)];
  }
  if (valueType === 'u16' || valueType === 'u8') {
    validateTypedValue(value, valueType, `${valueType}@${byteOffset}`);
    return [APPLY_STATE_PATCH, write.poolByteOffset, [[byteOffset, VALUE_TYPE_CODE[valueType], value]]];
  }
  throw new RangeError(`unsupported valueType '${valueType}'`);
}

function describeWriteRange(write) {
  if (write.view === 'visible' || write.opcode === SET_VISIBLE) {
    const bpe = write.visibleElementBytes || 2;
    return { start: write.poolByteOffset + write.byteOffset, end: write.poolByteOffset + write.byteOffset + bpe };
  }
  const size = TYPE_BYTES[write.valueType] || 4;
  return { start: write.poolByteOffset + write.byteOffset, end: write.poolByteOffset + write.byteOffset + size };
}

function localMaskOrDefault(mask, fallback) {
  return (mask && mask !== 0) ? mask : fallback;
}

function expandChannelOffsets(startOffset, channelCount, valueType) {
  const step = valueType === 'u16' ? 2 : (valueType === 'u8' ? 1 : 4);
  const out = new Array(channelCount);
  for (let i = 0; i < channelCount; i += 1) out[i] = startOffset + i * step;
  return out;
}

const BORDER_WIDTH_KEYWORDS = Object.freeze({ thin: 1, medium: 3, thick: 5 });
const BORDER_STYLE_KEYWORDS = new Set(['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']);

function parseBorderShorthandTokens(raw, ctx, label) {
  const text = normalizeNewlines(String(raw)).trim();
  if (!text) throw new RangeError(`${label}: empty border shorthand`);
  const words = splitTopLevelWords(text);
  let widthToken;
  let styleToken;
  const colorTokens = [];
  for (const word of words) {
    const lower = word.toLowerCase();
    if (!widthToken && (lower.endsWith('px') || lower === '0' || lower in BORDER_WIDTH_KEYWORDS)) {
      widthToken = word;
      continue;
    }
    if (!styleToken && BORDER_STYLE_KEYWORDS.has(lower)) {
      styleToken = lower;
      continue;
    }
    colorTokens.push(word);
  }
  if (colorTokens.length) {
    const joined = colorTokens.join(' ');
    parseColor(joined, { ...ctx, label: `${label} color` });
    widthToken = widthToken !== undefined ? widthToken : undefined;
  }
  if (widthToken === undefined && styleToken === undefined && !colorTokens.length) {
    throw new RangeError(`${label}: cannot decompose border shorthand '${raw}'`);
  }
  return { widthToken, styleToken, colorValue: colorTokens.length ? colorTokens.join(' ') : undefined };
}

function makeResultSkeleton() {
  return {
    ops: [],
    batches: [],
    dirtyRanges: [],
    dirtyClass: 0,
    dirtyClassMask: 0,
    dirtyClassLabel: 'none',
    dirtyClassNames: [],
    dirtyFlags: { layout: false, geom: false, field: false },
    unknownProperties: [],
    customProperties: [],
    skippedProperties: [],
    unresolvedProperties: [],
    errors: [],
    deferredProperties: [],
    unsupportedForDirectPrim: [],
    textColor: null,
    layoutProperties: [],
    paramRows: [],
    needsLayout: false,
    needsLayoutResolve: false,
    fallbackRequired: false,
    instanceF32: null,
  };
}

function compileInternal(inputEntries, options, mode) {
  const opts = options || {};
  if (opts === null || typeof opts !== 'object') throw new TypeError('options must be an object');
  const ctx = {
    ...opts,
    ...(opts.ctx || {}),
  };
  const strict = opts.strict !== false && opts.onError !== 'collect' && opts.allowUnresolved !== true;
  const markUnresolved = opts.markUnresolved !== undefined
    ? Boolean(opts.markUnresolved)
    : (mode === 'computed' ? false : !strict);
  const defaultPoolByteOffset = opts.poolByteOffset !== undefined ? opts.poolByteOffset : (ctx.poolByteOffset !== undefined ? ctx.poolByteOffset : 0);
  if (!Number.isInteger(defaultPoolByteOffset) || defaultPoolByteOffset < 0) {
    throw new RangeError(`poolByteOffset must be a non-negative integer, got ${defaultPoolByteOffset}`);
  }
  const viewPoolOffsets = { ...(opts.viewPoolByteOffsets || opts.viewPoolOffsets || {}), ...((opts.ctx && (opts.ctx.viewPoolByteOffsets || opts.ctx.viewPoolOffsets)) || {}) };
  const resolveVisibleBpe = (write) => {
    if (write.visibleElementBytes) return write.visibleElementBytes;
    if (opts.visibleBytesPerElement === 1 || opts.visibleBytesPerElement === 2) return opts.visibleBytesPerElement;
    if (ctx.visibleBytesPerElement === 1 || ctx.visibleBytesPerElement === 2) return ctx.visibleBytesPerElement;
    if (opts.visibleView && ArrayBuffer.isView(opts.visibleView)) return opts.visibleView.BYTES_PER_ELEMENT;
    if (opts.target && opts.target.visible && ArrayBuffer.isView(opts.target.visible)) return opts.target.visible.BYTES_PER_ELEMENT;
    if (ctx.target && ctx.target.visible && ArrayBuffer.isView(ctx.target.visible)) return ctx.target.visible.BYTES_PER_ELEMENT;
    return 2;
  };
  const poolOffsetForView = (view) => {
    const key = view === 'visible' ? 'visible' : view;
    const v = viewPoolOffsets[key] !== undefined ? viewPoolOffsets[key] : defaultPoolByteOffset;
    if (!Number.isInteger(v) || v < 0) throw new RangeError(`viewPoolByteOffsets.${key} must be a non-negative integer, got ${v}`);
    return v;
  };

  const out = makeResultSkeleton();
  const maskSet = new Set();
  let dirtyMask = 0;
  const rawRanges = [];
  const pendingWrites = [];
  const borderStylesRecord = {};
  const knownPropsSeen = new Set();

  const addUnknown = (rawProperty) => {
    if (!out.unknownProperties.includes(rawProperty)) out.unknownProperties.push(rawProperty);
    dirtyMask |= DIRTY_MASK.LAYOUT;
  };

  const addErrorOrDefer = (rawProperty, canonicalProp, rawValue, err, defaultMask) => {
    const message = err && err.message ? err.message : String(err);
    if (strict) {
      if (err instanceof Error) throw err;
      throw new Error(message);
    }
    out.errors.push({ property: canonicalProp || rawProperty, value: rawValue, message });
    out.unresolvedProperties.push(canonicalProp || rawProperty);
    out.needsLayoutResolve = true;
    if ((defaultMask & DIRTY_MASK.LAYOUT) !== 0) dirtyMask |= DIRTY_MASK.LAYOUT;
    else dirtyMask |= defaultMask || DIRTY_MASK.FIELD;
    out.deferredProperties.push({ property: canonicalProp || rawProperty, value: rawValue, reason: message, needsLayoutResolve: true });
  };

  const emitWrites = (propertyName, writes, localMask) => {
    const pendingBefore = pendingWrites.length;
    const opsBefore = out.ops.length;
    const rangesBefore = rawRanges.length;
    const stagedOps = [];
    const stagedRanges = [];
    try {
      for (const write of writes) {
        const viewPoolBase = write.poolByteOffset !== undefined ? write.poolByteOffset : poolOffsetForView(write.view);
        const normalized = { ...write, poolByteOffset: viewPoolBase };
        if (normalized.view === 'visible' || normalized.opcode === SET_VISIBLE) {
          normalized.visibleElementBytes = resolveVisibleBpe(normalized);
        }
        const op = buildOpForWrite(normalized);
        normalized.opcode = op[0];
        pendingWrites.push(normalized);
        stagedOps.push(op);
        const range = describeWriteRange(normalized);
        stagedRanges.push([range.start, range.end]);
      }
      for (const op of stagedOps) out.ops.push(op);
      for (const range of stagedRanges) rawRanges.push(range);
      dirtyMask |= localMask;
      if (localMask & DIRTY_MASK.LAYOUT) out.layoutProperties.push(propertyName);
    } catch (err) {
      pendingWrites.length = pendingBefore;
      out.ops.length = opsBefore;
      rawRanges.length = rangesBefore;
      throw err;
    }
  };

  const makeNumericF32Write = (byteOffset, value, view = 'f32') => ({
    view, valueType: 'f32', opcode: SET_F32, byteOffset, value: validateTypedValue(value, 'f32', 'field write'),
  });

  const emitColorWrites = (rgba, baseOffset, override, fallbackBase) => {
    const base = override && override.byteOffset !== undefined ? override.byteOffset : (baseOffset !== undefined ? baseOffset : fallbackBase);
    const view = override?.view || 'f32';
    const valueType = override?.valueType || view;
    const offsets = override?.offsets || expandChannelOffsets(base, rgba.length, valueType);
    emitWrites(override?.property || 'color', rgba.map((v, i) => ({
      view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offsets[i], value: v,
    })), (override && override.dirtyClassMask !== undefined) ? override.dirtyClassMask : DIRTY_MASK.FIELD);
  };

  // Pre-scan batch for transform / transform-origin so their composition is independent of key insertion order.
  const batchTransformState = (() => {
    let explicitTransform;
    let explicitOrigin;
    for (const entry of inputEntries) {
      if (typeof entry.property !== 'string') continue;
      const kebab = normalizeCssPropertyName(entry.property);
      const val = typeof entry.to === 'string' ? stripImportant(entry.to).value : entry.to;
      if (kebab === 'transform') explicitTransform = val;
      else if (kebab === 'transform-origin') explicitOrigin = val;
    }
    return { explicitTransform, explicitOrigin };
  })();

  const resolveAffineContextForSlot = () => {
    const valueCtx = { ...ctx };
    if (batchTransformState.explicitTransform !== undefined) valueCtx.transform = batchTransformState.explicitTransform;
    else if (opts.currentStyle && opts.currentStyle.transform !== undefined) valueCtx.transform = opts.currentStyle.transform;
    else if (ctx.currentStyle && ctx.currentStyle.transform !== undefined) valueCtx.transform = ctx.currentStyle.transform;

    if (batchTransformState.explicitOrigin !== undefined) valueCtx.transformOrigin = batchTransformState.explicitOrigin;
    else if (opts.currentStyle && opts.currentStyle.transformOrigin !== undefined) valueCtx.transformOrigin = opts.currentStyle.transformOrigin;
    else if (ctx.currentStyle && ctx.currentStyle.transformOrigin !== undefined) valueCtx.transformOrigin = ctx.currentStyle.transformOrigin;
    return valueCtx;
  };

  const emitTransformPairWrites = (localMask) => {
    const values = computeComposedTransformSlots(undefined, undefined, resolveAffineContextForSlot());
    const baseLinear = V_MAT_LINEAR;
    const baseT = V_MAT_T;
    emitWrites('transform', [
      ...values.slice(0, 4).map((v, i) => ({ view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: baseLinear + i * 4, value: v })),
      { view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: baseT, value: values[4] },
      { view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: baseT + 4, value: values[5] },
    ], localMask);
  };

  const compileSingleProperty = (rawProperty, rawValue, explicitFrom, hasExplicitFrom, important, depth = 0) => {
    if (depth > 6) throw new RangeError(`shorthand expansion depth exceeded at '${rawProperty}'`);
    if (typeof rawProperty !== 'string' || !rawProperty.trim()) throw new TypeError('property name must be a non-empty string');
    const trimmedProp = rawProperty.trim();
    const canonical = normalizeCssPropertyName(trimmedProp);
    const valueCtx = { ...ctx, property: canonical, label: `${canonical}('${String(rawValue)}')` };

    if (isCustomProperty(canonical)) {
      const consumers = opts.varConsumers || ctx.varConsumers;
      if (consumers && (typeof consumers === 'object') && Object.prototype.hasOwnProperty.call(consumers, canonical)) {
        const consumerList = Array.isArray(consumers[canonical]) ? consumers[canonical] : [consumers[canonical]];
        for (const targetProp of consumerList) {
          compileSingleProperty(targetProp, rawValue, undefined, false, important, depth + 1);
        }
        if (!out.customProperties.includes(canonical)) out.customProperties.push(canonical);
        return;
      }
      if (!out.customProperties.includes(canonical)) out.customProperties.push(canonical);
      addUnknown(trimmedProp);
      return;
    }

    const overrideMap = opts.fieldOverrides || ctx.fieldOverrides;
    const ownOverride = (key) => (overrideMap && Object.prototype.hasOwnProperty.call(overrideMap, key) ? overrideMap[key] : undefined);
    const override = ownOverride(trimmedProp) || ownOverride(canonical) || ownOverride(canonical.replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
    const baseDesc = getCssFieldDescriptor(canonical);
    let desc = baseDesc;
    if (override) {
      const view = override.view || baseDesc?.view || 'f32';
      const valueType = override.valueType || baseDesc?.valueType || (view === 'visible' ? 'u16' : view);
      const byteOffset = override.byteOffset !== undefined ? override.byteOffset : (baseDesc ? baseDesc.byteOffset : 0);
      const keepKind = override.kind || (baseDesc && override.view === undefined ? baseDesc.kind : 'scalar');
      const offsets = override.offsets || baseDesc?.offsets || [byteOffset];
      desc = {
        property: canonical,
        field: override.field || baseDesc?.field || canonical,
        kind: keepKind,
        view,
        valueType,
        opcode: override.opcode !== undefined ? override.opcode : writeOpcodeFor(valueType, view),
        byteOffset,
        offsets,
        explicitByteOffset: override.byteOffset !== undefined,
        dirtyClassMask: override.dirtyClassMask !== undefined ? override.dirtyClassMask : (typeof override.dirtyClass === 'number' ? override.dirtyClass : (override.dirtyClass ? dirtyClassStringToMaskLocal(override.dirtyClass) : (baseDesc ? baseDesc.dirtyClassMask : DIRTY_MASK.FIELD))),
        dirtyClass: typeof override.dirtyClass === 'string' ? override.dirtyClass : (baseDesc?.dirtyClass || 'field'),
        directFieldWrite: override.directFieldWrite !== undefined ? override.directFieldWrite : true,
        transformValue: override.transformValue || baseDesc?.transformValue || ((v) => Number(v)),
        transform: override.transform || (override.transformValue ? undefined : baseDesc?.transform),
      };
    }

    if (!desc) {
      if (rawValue === undefined || CSS_WIDE_KEYWORDS.includes(String(rawValue).trim().toLowerCase())) {
        addUnknown(trimmedProp);
        return;
      }
      if (String(rawValue).toLowerCase().includes('nan') || String(rawValue).toLowerCase().includes('infinity')) {
        addErrorOrDefer(trimmedProp, canonical, rawValue, new RangeError(`${canonical}: non-finite value '${rawValue}'`), DIRTY_MASK.LAYOUT);
        return;
      }
      addUnknown(trimmedProp);
      return;
    }

    const stripped = typeof rawValue === 'string' ? stripImportant(rawValue) : { value: rawValue, important: false };
    const value = stripped.value;
    const isImportant = Boolean(important || stripped.important);

    if (typeof value === 'string' && CSS_WIDE_KEYWORDS.includes(value.trim().toLowerCase())) {
      if (desc.directFieldWrite === false || desc.kind === 'layout-prop' || desc.kind === 'font-length') {
        const normalizedKw = value.trim().toLowerCase();
        out.deferredProperties.push({ property: canonical, value: normalizedKw, reason: 'css-wide-keyword-layout-token', dirtyClass: 'layout|geom' });
        dirtyMask |= localMaskOrDefault(desc.dirtyClassMask, DIRTY_MASK.LAYOUT | DIRTY_MASK.GEOM);
        return;
      }
      addErrorOrDefer(trimmedProp, canonical, value, new Error(`${canonical}: CSS-wide keyword '${value}' requires cascade resolution context`), desc.dirtyClassMask);
      return;
    }

    const currentStyle = opts.currentStyle || ctx.currentStyle;
    let compareFrom = hasExplicitFrom ? explicitFrom : undefined;
    let doCompare = hasExplicitFrom;
    if (!doCompare && currentStyle && (mode === 'delta' || opts.skipUnchanged === true)) {
      const found = lookupStyleProperty(currentStyle, canonical, trimmedProp);
      if (found.found) {
        compareFrom = found.value;
        doCompare = true;
      }
    }
    if (doCompare && valuesEquivalent(compareFrom, value, desc, valueCtx)) {
      if (!out.skippedProperties.includes(canonical)) out.skippedProperties.push(canonical);
      return;
    }

    knownPropsSeen.add(canonical);

    let localMask = override && override.dirtyClass !== undefined
      ? (typeof override.dirtyClass === 'number' ? override.dirtyClass : desc.dirtyClassMask)
      : desc.dirtyClassMask;
    if (override && override.dirtyClassMask !== undefined) localMask = override.dirtyClassMask;

    if (canonical === 'width' || canonical === 'height') {
      if (ctx.progressFill === true || ctx.selfContainedPaintRect === true || opts.progressFill === true) {
        localMask = DIRTY_MASK.FIELD;
      } else {
        localMask = DIRTY_MASK.LAYOUT;
      }
    }
    if (desc.kind === 'length' && desc.property.startsWith('border-') && (ctx.decorativeBorder === true || ctx.outlineOnly === true)) {
      localMask = DIRTY_MASK.GEOM | DIRTY_MASK.FIELD;
    }

    try {
      if (canonical === 'padding' || canonical === 'margin') {
        const q = expandQuadTokens(parseQuadTokens(value));
        for (const side of ['top', 'right', 'bottom', 'left']) {
          compileSingleProperty(`${canonical}-${side}`, q[side], undefined, false, isImportant, depth + 1);
        }
        return;
      }
      if (canonical === 'border-width') {
        const w = desc.transformValue(value, valueCtx);
        const offsets = override && override.offsets ? override.offsets : [V_INSETS, V_INSETS + 4, V_INSETS + 8, V_INSETS + 12];
        const view = override?.view || 'f32';
        const valueType = override?.valueType || view;
        emitWrites(canonical, w.map((val, i) => ({
          view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offsets[i], value: val,
        })), localMask);
        if ((localMask & DIRTY_MASK.LAYOUT) !== 0 && !out.deferredProperties.some((d) => d.property === canonical)) {
          out.deferredProperties.push({ property: canonical, values: w.slice(), reason: 'layout-writeback-required' });
        }
        return;
      }
      if (canonical === 'border-color') {
        const tokens = parseQuadTokens(value);
        const q = expandQuadTokens(tokens);
        const sides = ['top', 'right', 'bottom', 'left'];
        const sideColors = sides.map((s) => parseColor(q[s], { ...valueCtx, label: `border-${s}-color` }));
        const allSame = sideColors.every((c) => c.every((v, i) => Math.abs(v - sideColors[0][i]) < 1e-12));
        const sideOffsetsCtx = ctx.sideColorOffsets || opts.sideColorOffsets;
        if (allSame) {
          emitColorWrites(sideColors[0], (override && override.byteOffset !== undefined ? override.byteOffset : V_COLOR), override, V_COLOR);
          return;
        }
        if (sideOffsetsCtx && sides.every((s) => typeof sideOffsetsCtx[s] === 'number')) {
          for (let i = 0; i < sides.length; i += 1) {
            emitColorWrites(sideColors[i], sideOffsetsCtx[sides[i]], null, sideOffsetsCtx[sides[i]]);
          }
          return;
        }
        dirtyMask |= DIRTY_MASK.GEOM;
        out.deferredProperties.push({
          property: canonical,
          value: sides.map((s, i) => ({ side: s, color: sideColors[i].slice() })),
          reason: 'border-side-color-split-required',
          dirtyClass: 'geom',
          note: 'four-side non-uniform border colors require pre-split side sub-instances (supply ctx.sideColorOffsets to write them directly); never overwrite a single V_COLOR slot',
        });
        return;
      }
      if (desc.kind === 'border-side-color') {
        const rgba = parseColor(value, { ...valueCtx, label: canonical });
        const sideOffsetsCtx = ctx.sideColorOffsets || opts.sideColorOffsets;
        const hasSideBase = sideOffsetsCtx && typeof sideOffsetsCtx[desc.quadSide] === 'number';
        if (hasSideBase || override?.byteOffset !== undefined) {
          const base = hasSideBase ? sideOffsetsCtx[desc.quadSide] : override.byteOffset;
          emitColorWrites(rgba, base, override, base);
          return;
        }
        if (ctx.uniformBorderRing === true) {
          emitColorWrites(rgba, V_COLOR, override, V_COLOR);
          return;
        }
        // Check currentStyle / ctx.borderColors: if all four sides equal the target color, a single V_COLOR write suffices.
        const otherSideValues = [];
        const currentBorderColors = ctx.borderColors || ctx.currentBorderColors;
        if (Array.isArray(currentBorderColors) && currentBorderColors.length === 4) {
          const idxMap = { top: 0, right: 1, bottom: 2, left: 3 };
          for (const s of ['top', 'right', 'bottom', 'left']) {
            if (s !== desc.quadSide) otherSideValues.push(currentBorderColors[idxMap[s]]);
          }
        } else if (currentStyle) {
          for (const s of ['top', 'right', 'bottom', 'left']) {
            if (s !== desc.quadSide) {
              const found = lookupStyleProperty(currentStyle, `border-${s}-color`, `border-${s}-color`);
              if (found.found) otherSideValues.push(found.value);
            }
          }
        }
        if (otherSideValues.length === 3) {
          const othersRgba = otherSideValues.map((v) => parseColor(v, valueCtx));
          if (othersRgba.every((c) => c.every((v, i) => Math.abs(v - rgba[i]) < 1e-12))) {
            emitColorWrites(rgba, V_COLOR, override, V_COLOR);
            return;
          }
        }
        dirtyMask |= DIRTY_MASK.GEOM;
        out.deferredProperties.push({
          property: canonical,
          side: desc.quadSide,
          value: rgba.slice(),
          reason: 'border-side-color-split-required',
          dirtyClass: 'geom',
          note: `border-${desc.quadSide}-color has no dedicated side sub-instance offset in ctx.sideColorOffsets; skipped to avoid clobbering single-slot V_COLOR`,
        });
        return;
      }
      if (desc.shorthand === 'border' || desc.shorthand === 'border-side') {
        const parsed = parseBorderShorthandTokens(value, valueCtx, canonical);
        const sides = desc.quadSide ? [desc.quadSide] : ['top', 'right', 'bottom', 'left'];
        let widthExpanded = false;
        if (parsed.widthToken !== undefined) {
          const wt = parsed.widthToken.toLowerCase() in BORDER_WIDTH_KEYWORDS ? `${BORDER_WIDTH_KEYWORDS[parsed.widthToken.toLowerCase()]}px` : parsed.widthToken;
          for (const side of sides) {
            let fromSub;
            let hasFromSub = false;
            if (currentStyle) {
              const found = lookupStyleProperty(currentStyle, `border-${side}-width`, `border-${side}-width`);
              if (found.found) { fromSub = found.value; hasFromSub = true; }
            }
            compileSingleProperty(`border-${side}-width`, wt, fromSub, hasFromSub, isImportant, depth + 1);
          }
          widthExpanded = true;
        }
        if (parsed.colorValue !== undefined) {
          if (sides.length === 4) {
            const rgba = parseColor(parsed.colorValue, valueCtx);
            emitColorWrites(rgba, override?.byteOffset !== undefined ? override.byteOffset : V_COLOR, override, V_COLOR);
          } else {
            compileSingleProperty(`border-${sides[0]}-color`, parsed.colorValue, undefined, false, isImportant, depth + 1);
          }
        }
        if (parsed.styleToken !== undefined) {
          compileSingleProperty(sides.length === 4 ? 'border-style' : `border-${sides[0]}-style`, parsed.styleToken, undefined, false, isImportant, depth + 1);
        }
        if (!widthExpanded && parsed.widthToken === undefined && parsed.colorValue === undefined && parsed.styleToken === undefined) {
          throw new RangeError(`${canonical}: empty shorthand expansion`);
        }
        return;
      }
      if (desc.shorthand === 'background') {
        const text = String(value).trim().toLowerCase();
        if (text === 'none') {
          compileSingleProperty('background-image', 'none', undefined, false, isImportant, depth + 1);
          return;
        }
        try {
          parseColor(value, valueCtx);
          compileSingleProperty('background-color', value, undefined, false, isImportant, depth + 1);
          return;
        } catch {
          if (text.includes('gradient(') || text.startsWith('url(')) {
            compileSingleProperty('background-image', value, undefined, false, isImportant, depth + 1);
            return;
          }
          throw new RangeError(`background: unsupported shorthand value '${value}'`);
        }
      }

      if (canonical === 'background-image') {
        const text = normalizeNewlines(String(value)).trim();
        const lower = text.toLowerCase();
        if (lower === 'none') {
          const writes = [];
          const fillPrimParam = ctx.fillPrimParam !== undefined ? ctx.fillPrimParam : encodePrimParam(PRIM_MODE.FILL, ctx.subFlags || 0);
          // Encodable primParam domain is primMode + subFlags*256 in [0, 65295]
          // (see encodePrimParam/decodePrimParam); the fallback above yields
          // 256*subFlags for FILL, so the bound must cover the full domain.
          if (!Number.isInteger(fillPrimParam) || fillPrimParam < 0 || fillPrimParam > 65295) {
            throw new RangeError(`background-image: fillPrimParam ${fillPrimParam} must be an integer encodable primParam in [0, 65295]`);
          }
          if (opts.setPrimMode !== false && ctx.setPrimMode !== false && !override) {
            writes.push(makeNumericF32Write(V_PRIM_PARAM, fillPrimParam, 'f32'));
          }
          if (!override) {
            writes.push(makeNumericF32Write(V_PARAM_ROW, 0, 'f32'));
          } else {
            const view = override.view || 'f32';
            const valueType = override.valueType || view;
            writes.push({ view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: override.byteOffset !== undefined ? override.byteOffset : V_PARAM_ROW, value: 0 });
          }
          emitWrites(canonical, writes, DIRTY_MASK.FIELD);
          return;
        }
        const singleGradientLayer = !(text.includes(',') && splitTopLevel(text, ',').length > 1 && /,\s*(?:url\(|linear-gradient|radial-gradient|conic-gradient|repeating-)/i.test(text));
        const isRadialGradient = lower.startsWith('radial-gradient(') || lower.startsWith('repeating-radial-gradient(');
        // P2-1 consumer-capability gate: prototype batch shaders still decode
        // 0x02 rows as linear. Only emit radial rows when the consumer opts
        // in via ctx.gradientConsumerSupportsRadial === true; otherwise defer
        // (never emit a row the active shader would silently misrender).
        // Linear rows are unaffected. Default (no ctx flag) defers radial.
        const radialConsumerSupports = (ctx.gradientConsumerSupportsRadial === true)
          || (opts.gradientConsumerSupportsRadial === true);
        if (isRadialGradient && singleGradientLayer && !radialConsumerSupports) {
          out.deferredProperties.push({ property: canonical, reason: 'radial-gradient consumer does not support rowKind 0x02 (set ctx.gradientConsumerSupportsRadial); deferring instead of emitting a linear-misrendered row', dirtyClass: 'field' });
          dirtyMask |= DIRTY_MASK.FIELD;
          return;
        }
        if ((lower.startsWith('linear-gradient(') || lower.startsWith('repeating-linear-gradient(') || lower.startsWith('radial-gradient(') || lower.startsWith('repeating-radial-gradient(')) && singleGradientLayer) {
          const boxOpt = opts.box || ctx.box || (ctx.rect && Array.isArray(ctx.rect) && ctx.rect.length === 4 ? [ctx.rect[2] - ctx.rect[0], ctx.rect[3] - ctx.rect[1]] : undefined);
          const resolver = ctx.currentColorResolver !== undefined ? ctx.currentColorResolver : { currentColor: ctx.currentColor };
          const packedRow = packGradientRow(text, resolver, { box: boxOpt, maxStops: MAX_GRADIENT_STOPS, ctx: valueCtx });
          let paramRow;
          if (typeof opts.internGradient === 'function') {
            paramRow = opts.internGradient(text, packedRow, valueCtx);
          } else if (opts.gradientTable && typeof opts.gradientTable.intern === 'function') {
            paramRow = opts.gradientTable.intern(packedRow);
          } else if (typeof ctx.internGradient === 'function') {
            paramRow = ctx.internGradient(text, packedRow, valueCtx);
          } else if (ctx.paramRow !== undefined && ctx.paramRow !== null) {
            paramRow = ctx.paramRow;
          }
          if (paramRow !== undefined && paramRow !== null) {
            if (!Number.isInteger(paramRow) || paramRow < 0 || paramRow >= (1 << 24)) {
              throw new RangeError(`background-image: resolved paramRow ${paramRow} must be an integer in [0, 2^24)`);
            }
            const view = override?.view || 'f32';
            const valueType = override?.valueType || view;
            const offset = override?.byteOffset !== undefined ? override.byteOffset : V_PARAM_ROW;
            const writes = [{ view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offset, value: paramRow }];
            if (opts.setPrimMode !== false && ctx.setPrimMode !== false && !override) {
              writes.unshift(makeNumericF32Write(V_PRIM_PARAM, PRIM_MODE.GRADIENT, 'f32'));
            }
            emitWrites(canonical, writes, DIRTY_MASK.FIELD);
            out.paramRows.push({ property: canonical, css: text, paramRow, rowIndex: paramRow, data: packedRow });
          } else {
            out.paramRows.push({ property: canonical, css: text, paramRow: null, rowIndex: null, data: packedRow });
            out.deferredProperties.push({ property: canonical, reason: 'paramRow requires opts.gradientTable or opts.internGradient', dirtyClass: 'field' });
            dirtyMask |= DIRTY_MASK.FIELD;
          }
          return;
        }
        if (text.includes(',') && splitTopLevel(text, ',').length > 1) {
          out.deferredProperties.push({ property: canonical, reason: 'multi-layer background-image requires precompiled layer table', dirtyClass: 'geom|field' });
          dirtyMask |= DIRTY_MASK.GEOM | DIRTY_MASK.FIELD;
          return;
        }
        if (typeof ctx.texLayer === 'number' || typeof ctx.paramRow === 'number') {
          const offset = override?.byteOffset !== undefined ? override.byteOffset : V_PARAM_ROW;
          const val = typeof ctx.paramRow === 'number' ? ctx.paramRow : ctx.texLayer;
          emitWrites(canonical, [makeNumericF32Write(offset, val)], DIRTY_MASK.FIELD);
          return;
        }
        out.deferredProperties.push({ property: canonical, reason: 'non-linear background-image requires texture handle or layer table', dirtyClass: 'field' });
        dirtyMask |= DIRTY_MASK.FIELD;
        return;
      }

      if (desc.kind === 'border-style') {
        const tokens = splitTopLevelWords(value);
        if (tokens.length > 1) {
          if (desc.quadSide) throw new RangeError(`${canonical}: side border-style expects 1 keyword, got '${value}'`);
          const q = expandQuadTokens(parseQuadTokens(value));
          for (const side of ['top', 'right', 'bottom', 'left']) {
            compileSingleProperty(`border-${side}-style`, q[side], undefined, false, isImportant, depth + 1);
          }
          return;
        }
        const styleKw = desc.transformValue(value, valueCtx);
        const styleSide = desc.quadSide || 'all';
        // ctx may be shared/frozen across compiles; never mutate the caller's map.
        // Keep an internal per-compile record instead of writing back into ctx.
        borderStylesRecord[styleSide] = styleKw;

        if (override) {
          const view = override.view || 'f32';
          const valueType = override.valueType || view;
          emitWrites(canonical, [{ view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: override.byteOffset !== undefined ? override.byteOffset : V_PRIM_PARAM, value: styleKw }], localMask);
          return;
        }

        if (styleKw === 'none' || styleKw === 'hidden') {
          // Never write primParam=0 (FILL) for a ring slot: writing FILL would paint a solid box.
          // Hide via SET_VISIBLE on visible/u16 view when available, or defer to ring suppression with GEOM.
          if (ctx.borderVisibleByteOffset !== undefined || ctx.borderVisibleTarget || ctx.emitVisibleForBorderStyle === true) {
            const vOffset = ctx.borderVisibleByteOffset !== undefined ? ctx.borderVisibleByteOffset : 0;
            const w = [{ view: 'visible', valueType: 'u16', opcode: SET_VISIBLE, byteOffset: vOffset, value: 0, visibleElementBytes: resolveVisibleBpe({ visibleElementBytes: ctx.visibleBytesPerElement }) }];
            emitWrites(canonical, w, DIRTY_MASK.FIELD);
          }
          dirtyMask |= DIRTY_MASK.GEOM;
          out.deferredProperties.push({
            property: canonical,
            value: styleKw,
            reason: 'border-style-none-hide-ring',
            dirtyClass: 'geom',
            detail: 'border-style none/hidden suppresses ring sub-instance emission; V_PRIM_PARAM is left untouched so primMode is never switched to FILL',
          });
          return;
        }

        if (styleKw === 'solid') {
          const subFlags = ctx.ringSubFlags !== undefined ? ctx.ringSubFlags : 0;
          const ringPrimParam = encodePrimParam(PRIM_MODE.RING, subFlags);
          const writes = [makeNumericF32Write(V_PRIM_PARAM, ringPrimParam, 'f32')];
          if (ctx.restoreRingVisibility !== false && ctx.borderVisibleByteOffset !== undefined) {
            writes.push({ view: 'visible', valueType: 'u16', opcode: SET_VISIBLE, byteOffset: ctx.borderVisibleByteOffset, value: 1, visibleElementBytes: resolveVisibleBpe({ visibleElementBytes: ctx.visibleBytesPerElement }) });
          }
          emitWrites(canonical, writes, DIRTY_MASK.FIELD);
          return;
        }

        // dashed / dotted / double / groove / ridge / inset / outset:
        // subFlags bit assignments for dashes are not frozen in prototypes/batch shader (only primMode 0..3 exist),
        // so never fabricate subFlags or write a bogus primMode. Mark GEOM and defer for sub-instance/split topology.
        dirtyMask |= DIRTY_MASK.GEOM;
        const reason = `border-style-${styleKw}-topology-or-prim3-required`;
        out.unsupportedForDirectPrim.push({ property: canonical, value: styleKw, reason });
        out.deferredProperties.push({
          property: canonical,
          value: styleKw,
          reason,
          dirtyClass: 'geom',
          detail: `border-style '${styleKw}' requires dash arc-length (primMode 3 parameter row) or per-side fill sub-instance expansion; no subFlags bit is invented`,
        });
        return;
      }

      if (desc.kind === 'border-radius') {
        const writes = borderRadiusWrites(value, valueCtx);
        emitWrites(canonical, writes, localMask);
        if (ctx.notifyClipChain !== false) out.deferredProperties.push({ property: canonical, reason: 'clipChain radius sync notification (clipSetId re-intern if used as ancestor clip)', dirtyClass: 'field' });
        return;
      }
      if (desc.kind === 'corner-radius') {
        const writes = desc.transform(value, valueCtx);
        emitWrites(canonical, writes, localMask);
        return;
      }
      if (desc.kind === 'box-extent') {
        const px = desc.transformValue(value, valueCtx);
        let originCoord = 0;
        if (desc.axis === 'x') {
          originCoord = ctx.originX0 !== undefined ? ctx.originX0 : (ctx.boxOrigin && ctx.boxOrigin[0] !== undefined ? ctx.boxOrigin[0] : (ctx.rect && ctx.rect.length === 4 ? ctx.rect[0] : (ctx.x0 !== undefined ? ctx.x0 : 0)));
        } else {
          originCoord = ctx.originY0 !== undefined ? ctx.originY0 : (ctx.boxOrigin && ctx.boxOrigin[1] !== undefined ? ctx.boxOrigin[1] : (ctx.rect && ctx.rect.length === 4 ? ctx.rect[1] : (ctx.y0 !== undefined ? ctx.y0 : 0)));
        }
        originCoord = toFiniteRequired(originCoord, `${canonical} origin`);
        const boundValue = toFiniteRequired(originCoord + px, `${canonical} bound`);
        const view = override?.view || 'f32';
        const valueType = override?.valueType || view;
        const offset = override?.byteOffset !== undefined ? override.byteOffset : desc.byteOffset;
        emitWrites(canonical, [{ view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offset, value: boundValue }], localMask);
        if (localMask & DIRTY_MASK.LAYOUT) {
          out.deferredProperties.push({ property: canonical, parsedValue: px, reason: 'direct V_RECT edge write applied; full layout still queued because width/height affects layout' });
        }
        return;
      }

      if (desc.kind === 'transform' || desc.kind === 'transform-origin') {
        if (!override && (canonical === 'transform' || canonical === 'transform-origin')) {
          emitTransformPairWrites(localMask);
          return;
        }
        const values = desc.transformValue(value, valueCtx);
        const base = override && override.byteOffset !== undefined ? override.byteOffset : desc.byteOffset;
        const view = (override && override.view) || 'f32';
        const valueType = (override && override.valueType) || view;
        const offsets = override && override.offsets ? override.offsets : expandChannelOffsets(base, values.length, valueType);
        emitWrites(canonical, values.map((v, i) => ({
          view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offsets[i], value: v,
        })), localMask);
        return;
      }

      if (desc.kind === 'filter-param-row') {
        const text = String(value).trim().toLowerCase();
        if (text === 'none') {
          emitWrites(canonical, [makeNumericF32Write(offsetForFilter(ctx, override), -1)], localMask);
          return;
        }
        const rowResolver = opts.filterParamResolver || ctx.filterParamResolver;
        if (typeof rowResolver === 'function') {
          const row = rowResolver(value, valueCtx);
          emitWrites(canonical, [makeNumericF32Write(offsetForFilter(ctx, override), toFiniteRequired(row, canonical))], localMask);
        } else if (ctx.filterParamRow !== undefined) {
          emitWrites(canonical, [makeNumericF32Write(offsetForFilter(ctx, override), toFiniteRequired(ctx.filterParamRow, canonical))], localMask);
        } else {
          if (text.includes('drop-shadow(') || text.includes('blur(')) out.fallbackRequired = true;
          out.deferredProperties.push({ property: canonical, reason: 'filter parameter row requires opts.filterParamResolver', dirtyClass: 'field' });
          dirtyMask |= DIRTY_MASK.FIELD;
        }
        return;
      }

      if (desc.kind === 'box-shadow' || desc.kind === 'clip-path') {
        const parsed = desc.transformValue(value, valueCtx);
        if (desc.kind === 'box-shadow' && typeof opts.shadowWriter === 'function') {
          const writes = opts.shadowWriter(value, parsed, valueCtx) || [];
          emitWrites(canonical, writes.map((w) => normalizeExternalWrite(w, poolOffsetForView)), localMask);
        } else if (desc.kind === 'clip-path' && ctx.clipPathParamRow !== undefined) {
          emitWrites(canonical, [makeNumericF32Write(override?.byteOffset ?? V_AUX1, toFiniteRequired(ctx.clipPathParamRow, canonical))], localMask);
        } else {
          out.deferredProperties.push({ property: canonical, value: parsed, reason: 'requires pre-interned parameter row / shadow sub-slot context', dirtyClass: localMask === DIRTY_MASK.FIELD ? 'field' : 'geom|field' });
          dirtyMask |= localMask || DIRTY_MASK.GEOM;
        }
        return;
      }

      if (desc.directFieldWrite === false || desc.kind === 'layout-prop' || desc.kind === 'font-length' || desc.kind === 'layout-length' || desc.kind === 'display' || desc.kind === 'layout-quad') {
        if (desc.kind === 'font-length' || desc.property === 'text-indent') {
          const px = desc.transformValue(value, valueCtx);
          if (ctx.textSlotParamOffsets && typeof ctx.textSlotParamOffsets[canonical] === 'number' && typeof px === 'number') {
            const off = ctx.textSlotParamOffsets[canonical];
            emitWrites(canonical, [makeNumericF32Write(off, px)], localMask);
          } else {
            out.deferredProperties.push({ property: canonical, parsedValue: px, reason: 'layout metric update requires layout queue / TextSlot layout recompute (or layoutStyleId intern)', dirtyClass: 'layout|geom' });
            dirtyMask |= localMask;
          }
          return;
        }
        const token = desc.transformValue(value, valueCtx);
        const info = desc.kind === 'layout-prop' ? resolvedLayoutTarget(desc, value, valueCtx, ctx) : null;
        if (info && info.writes && info.writes.length) {
          emitWrites(canonical, info.writes, localMask);
        } else {
          out.deferredProperties.push({ property: canonical, value: token, reason: 'layout geometry is produced by the LAYOUT/GEOM pass writeback into V_RECT/slot offsets', dirtyClass: localMask === DIRTY_MASK.LAYOUT ? 'layout' : 'layout|geom' });
          if (canonical === 'overflow' || canonical === 'overflow-x' || canonical === 'overflow-y') out.deferredProperties[out.deferredProperties.length - 1].note = 'pure scroll offset changes may downgrade to FIELD via matrix/clip translation';
          dirtyMask |= localMask;
        }
        return;
      }

      if (desc.kind === 'text-color') {
        const rgba = desc.transformValue(value, valueCtx);
        out.textColor = rgba.slice();
        const explicitTextOffset = (override && override.byteOffset !== undefined) ? override.byteOffset
          : (ctx.textColorOffset !== undefined ? ctx.textColorOffset : undefined);
        const wantsDirectTextWrite = ctx.targetKind === 'text'
          || ctx.writeTextColor === true
          || ctx.writeTextColorToSlot === true
          || explicitTextOffset !== undefined
          || (ctx.instanceKind === 'tex' || ctx.targetKind === 'tex');
        if (wantsDirectTextWrite) {
          let baseOffset = explicitTextOffset !== undefined ? explicitTextOffset : (ctx.textColorOffset !== undefined ? ctx.textColorOffset : (ctx.instanceKind === 'tex' || ctx.targetKind === 'tex' ? T_TINT : TEXT_SLOT_F32_LAYOUT.colorRGBA));
          if (ctx.targetKind === 'text' && ctx.textSlotF32Base !== undefined && explicitTextOffset === undefined) baseOffset = ctx.textSlotF32Base;
          const view = override?.view || 'f32';
          const valueType = override?.valueType || view;
          const offsets = override?.offsets || expandChannelOffsets(baseOffset, rgba.length, valueType);
          const writes = rgba.map((v, i) => ({
            view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offsets[i], value: v,
          }));
          emitWrites(canonical, writes, DIRTY_MASK.FIELD);
          return;
        }
        out.deferredProperties.push({
          property: canonical,
          value: rgba.slice(),
          textColor: rgba.slice(),
          reason: 'text-color-routed-to-text-slot (never V_COLOR background slot)',
          dirtyClass: 'field',
        });
        return;
      }

      let offset = desc.byteOffset;
      if (canonical === 'opacity' && (ctx.instanceKind === 'tex' || ctx.targetKind === 'tex')) offset = T_OPACITY;
      if (canonical === 'z-index' && ctx.metaOffsets && typeof ctx.metaOffsets.zIndex === 'number') offset = ctx.metaOffsets.zIndex;
      if (canonical === 'visibility') offset = ctx.visibleByteOffset !== undefined ? ctx.visibleByteOffset : (override?.byteOffset !== undefined ? override.byteOffset : VISIBLE_FLAG_BYTE_OFFSET);
      if (override && override.byteOffset !== undefined) offset = override.byteOffset;

      const view = desc.view || (override?.view) || 'f32';
      const valueType = desc.valueType || (view === 'visible' ? 'u16' : view);
      const rawTransformed = desc.transformValue(value, valueCtx);

      const values = Array.isArray(rawTransformed)
        ? rawTransformed
        : (rawTransformed && typeof rawTransformed === 'object' && Array.isArray(rawTransformed.value) ? rawTransformed.value : [rawTransformed]);
      let offsets;
      if (override && override.offsets) offsets = override.offsets.slice();
      else if (values.length > 1) offsets = expandChannelOffsets(offset, values.length, valueType);
      else offsets = [offset];

      const writes = values.map((v, i) => {
        if (desc.opcode === SET_VISIBLE) return { view: 'visible', valueType: 'u16', opcode: SET_VISIBLE, byteOffset: offsets[i], value: v };
        return { view, valueType, opcode: writeOpcodeFor(valueType, view), byteOffset: offsets[i], value: v };
      });
      emitWrites(canonical, writes, localMask);
    } catch (err) {
      if (err && err.code === 'SKIP_UNRESOLVED') return;
      const isLengthLike = desc.kind === 'length' || desc.kind === 'layout-length' || desc.kind === 'font-length' || desc.kind === 'box-extent';
      addErrorOrDefer(trimmedProp, canonical, value, err, desc.dirtyClassMask || (isLengthLike ? DIRTY_MASK.LAYOUT : DIRTY_MASK.FIELD));
    }
  };

  for (const entry of inputEntries) {
    compileSingleProperty(entry.property, entry.to, entry.from, Boolean(entry.hasExplicitFrom), entry.important === true, 0);
  }

  out.dirtyClassMask = dirtyMask;
  out.dirtyFlags = {
    layout: (dirtyMask & DIRTY_MASK.LAYOUT) !== 0,
    geom: (dirtyMask & DIRTY_MASK.GEOM) !== 0,
    field: (dirtyMask & DIRTY_MASK.FIELD) !== 0,
  };
  out.dirtyClassNames = [];
  if (out.dirtyFlags.layout) out.dirtyClassNames.push('layout');
  if (out.dirtyFlags.geom) out.dirtyClassNames.push('geom');
  if (out.dirtyFlags.field) out.dirtyClassNames.push('field');
  out.dirtyClassLabel = out.dirtyClassNames.length ? out.dirtyClassNames.join('|') : 'none';
  out.dirtyClass = out.dirtyClassLabel;
  out.needsLayout = out.dirtyFlags.layout;

  const mergedPoolRanges = mergeDirtyRanges(rawRanges.map(([s, e]) => ({ start: s, end: e })));
  out.dirtyRanges = opts.dirtyRangeTuples === true || opts.dirtyRangesFormat === 'tuple'
    ? mergedPoolRanges.map((r) => [r.start, r.end])
    : mergedPoolRanges;

  const groupOrder = ['f32', 'u32', 'i32', 'u16', 'u8', 'visible'];
  const grouped = new Map();
  for (const write of pendingWrites) {
    let list = grouped.get(write.view);
    if (!list) {
      list = [];
      grouped.set(write.view, list);
    }
    list.push(write);
  }
  for (const view of groupOrder) {
    const list = grouped.get(view);
    if (!list || !list.length) continue;
    const viewPoolByteOffset = poolOffsetForView(view);
    const batchOps = list.map((w) => buildOpForWrite({ ...w, poolByteOffset: viewPoolByteOffset }));
    const batchVisibleBpe = list[0].visibleElementBytes || 2;
    const localRanges = [];
    for (const op of batchOps) {
      applySlotOpsToCollectOnly(op, localRanges, viewPoolByteOffset, view, batchVisibleBpe);
    }
    out.batches.push({
      view,
      viewKey: view === 'visible' ? 'visible' : view,
      poolByteOffset: viewPoolByteOffset,
      ops: batchOps,
      dirtyRanges: mergeDirtyRanges(localRanges.map(([s, e]) => ({ start: s, end: e }))),
      writeCount: list.length,
      byteLength: localRanges.reduce((acc, r) => acc + (r[1] - r[0]), 0),
    });
  }

  if (mode === 'computed' || opts.buildInstanceF32 === true) {
    const isTex = ctx.instanceKind === 'tex' || ctx.targetKind === 'tex';
    let sizeFloats = isTex ? TEX_STRIDE_BYTES / 4 : VEC_STRIDE_BYTES / 4;
    for (const w of pendingWrites) {
      if (w.view === 'f32') sizeFloats = Math.max(sizeFloats, Math.ceil((w.byteOffset + 4) / 4));
    }
    const f32 = new Float32Array(sizeFloats);
    const f32Ops = [];
    for (const op of out.ops) {
      if (op[0] === SET_F32) f32Ops.push(op);
    }
    applySlotOps({ f32, poolByteOffset: 0 }, f32Ops, []);
    out.instanceF32 = f32;
  }

  return out;
}

function applySlotOpsToCollectOnly(op, ranges, basePoolOffset, view, visibleBpe = 2) {
  const code = op[0];
  if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
    ranges.push([basePoolOffset + op[1], basePoolOffset + op[1] + 4]);
  } else if (code === SET_VISIBLE) {
    ranges.push([basePoolOffset + op[1], basePoolOffset + op[1] + visibleBpe]);
  } else if (code === APPLY_STATE_PATCH) {
    const table = op.length >= 3 ? op[2] : op[1];
    for (const entry of table) {
      const vt = entry[1];
      const size = vt === PATCH_VALUE_TYPES.U16 ? 2 : (vt === PATCH_VALUE_TYPES.U8 ? 1 : 4);
      ranges.push([basePoolOffset + opRangeOffset(op, entry[0]), basePoolOffset + opRangeOffset(op, entry[0]) + size]);
    }
  }
}

function opRangeOffset(op, entryOffset) {
  // entry offsets are view-relative; poolByteOffset for u16/u8 equals target view's pool base.
  return entryOffset;
}

function writeOpcodeFor(valueType, view) {
  if (view === 'visible') return SET_VISIBLE;
  if (valueType === 'f32') return SET_F32;
  if (valueType === 'u32') return SET_U32;
  if (valueType === 'i32') return SET_I32;
  return APPLY_STATE_PATCH;
}

function dirtyClassStringToMaskLocal(text) {
  let mask = 0;
  for (const part of String(text).toLowerCase().split(/[|,+\s]+/).filter(Boolean)) {
    if (part === 'layout' || part === 'l') mask |= DIRTY_MASK.LAYOUT;
    else if (part === 'geom' || part === 'g') mask |= DIRTY_MASK.GEOM;
    else if (part === 'field' || part === 'f') mask |= DIRTY_MASK.FIELD;
  }
  return mask;
}

function isCustomProperty(name) {
  return name.startsWith('--');
}

function toFiniteRequired(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  return value;
}

function offsetForFilter(ctx, override) {
  if (override?.byteOffset !== undefined) return override.byteOffset;
  if (ctx.filterOffset !== undefined) return ctx.filterOffset;
  return (ctx.instanceKind === 'vec' || ctx.targetKind === 'vec') ? V_AUX1 : T_FILTER_PARAM_ROW;
}

function normalizeExternalWrite(w, poolOffsetForView) {
  const view = w.view || w.viewKind || 'f32';
  const valueType = w.valueType || (view === 'visible' ? 'u16' : view);
  return {
    view,
    valueType,
    opcode: w.opcode !== undefined ? w.opcode : writeOpcodeFor(valueType, view),
    byteOffset: w.byteOffset !== undefined ? w.byteOffset : w.offset,
    value: w.value,
    poolByteOffset: w.poolByteOffset !== undefined ? w.poolByteOffset : poolOffsetForView(view),
  };
}

function sidesAll(quadSide, styleKey) {
  if (quadSide) return [styleKey];
  return [styleKey, styleKey, styleKey, styleKey];
}

function borderRadiusWrites(value, valueCtx) {
  const { parseCornerRadiiPairs } = internalRadiusHelpers;
  const pairs = parseCornerRadiiPairs(value, valueCtx);
  const hole = computeHoleRadii(pairs, valueCtx.borderInsets || valueCtx.insets);
  const outer = [
    pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1],
    pairs[2][0], pairs[2][1], pairs[3][0], pairs[3][1],
  ];
  const holes = [
    hole[0][0], hole[0][1], hole[1][0], hole[1][1],
    hole[2][0], hole[2][1], hole[3][0], hole[3][1],
  ];
  const writes = [];
  outer.forEach((v, i) => {
    const base = i < 4 ? V_R01 : V_R23;
    writes.push({ view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: base + (i % 4) * 4, value: v });
  });
  holes.forEach((v, i) => {
    const base = i < 4 ? V_HR01 : V_HR23;
    writes.push({ view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: base + (i % 4) * 4, value: v });
  });
  return writes;
}

import { parseCornerRadiiPairs as _parseCornerRadiiPairs } from './vec-layout.mjs';
const internalRadiusHelpers = { parseCornerRadiiPairs: _parseCornerRadiiPairs };

function resolvedLayoutTarget(desc, value, valueCtx, ctx) {
  if (ctx.layoutRects && ctx.layoutRects[desc.property]) {
    const rect = ctx.layoutRects[desc.property];
    const base = ctx.instanceKind === 'tex' ? T_RECT : V_RECT;
    return {
      writes: [0, 1, 2, 3].map((i) => ({ view: 'f32', valueType: 'f32', opcode: SET_F32, byteOffset: base + i * 4, value: toFiniteRequired(rect[i], 'rect') })),
    };
  }
  return null;
}

export function compileStyleDelta(diffEntries, opts) {
  const entries = normalizeInputEntries(diffEntries, 'compileStyleDelta');
  return compileInternal(entries, opts || {}, 'delta');
}

export function compileComputedFields(computedStyle, opts) {
  const options = opts || {};
  let source = computedStyle;
  if (computedStyle && typeof computedStyle.getPropertyValue === 'function' && Object.keys(computedStyle).length === 0) {
    const keys = options.properties || [];
    source = {};
    for (const key of keys) source[key] = computedStyle.getPropertyValue(key);
  }
  const entries = normalizeInputEntries(source, 'compileComputedFields').map((e) => ({
    ...e,
    hasExplicitFrom: options.diffFromCurrent === true ? true : e.hasExplicitFrom,
    from: options.diffFromCurrent === true ? lookupStyleProperty(options.currentStyle || {}, normalizeCssPropertyName(e.property), e.property).value : e.from,
  }));
  return compileInternal(entries, options, options.diffFromCurrent === true ? 'delta' : 'computed');
}

export function applyCompiledStyleOps(target, compiled, dirtyRanges) {
  if (!target || typeof target !== 'object') throw new TypeError('applyCompiledStyleOps: target must be a views object');
  if (!compiled || typeof compiled !== 'object') throw new TypeError('applyCompiledStyleOps: compiled must be a compile result');
  const dirty = dirtyRanges === undefined ? [] : dirtyRanges;
  const defaultBase = target.poolByteOffset !== undefined ? target.poolByteOffset : (target.viewByteOffset || 0);
  const viewPoolOffsets = target.viewPoolByteOffsets || target.viewPoolOffsets || {};
  const batches = Array.isArray(compiled.batches) && compiled.batches.length
    ? compiled.batches
    : [{ view: null, poolByteOffset: defaultBase, ops: compiled.ops || [] }];

  let applied = 0;
  for (const batch of batches) {
    const view = batch.view;
    const runtimeBase = view && viewPoolOffsets[view] !== undefined ? viewPoolOffsets[view] : defaultBase;
    let targetObj;
    if (view === 'visible') {
      if (target.visible) targetObj = { visible: target.visible, poolByteOffset: runtimeBase, visiblePoolByteOffset: target.visiblePoolByteOffset !== undefined ? target.visiblePoolByteOffset : (viewPoolOffsets.visible !== undefined ? viewPoolOffsets.visible : runtimeBase) };
      else if (target.u16) targetObj = { u16: target.u16, poolByteOffset: runtimeBase, visiblePoolByteOffset: runtimeBase };
      else targetObj = { u8: target.u8, poolByteOffset: runtimeBase, visiblePoolByteOffset: runtimeBase };
    } else if (view) {
      targetObj = { [view]: target[view], poolByteOffset: runtimeBase };
    } else {
      targetObj = { ...target };
    }
    const adjustedOps = batch.ops.map((op) => {
      if (Array.isArray(op) && op[0] === APPLY_STATE_PATCH && op.length >= 3) {
        return [APPLY_STATE_PATCH, runtimeBase, op[2]];
      }
      return op;
    });
    applySlotOps(targetObj, adjustedOps, dirty);
    applied += adjustedOps.length;
  }
  return { dirtyRanges: dirty, appliedOps: applied };
}

export function buildStatePatchTable(compiled, valueTypes) {
  if (!compiled || !Array.isArray(compiled.ops)) throw new TypeError('buildStatePatchTable: expected compiled result');
  const table = [];
  const codeFor = (op) => {
    const fallback = op === SET_F32 ? PATCH_VALUE_TYPES.F32 : (op === SET_U32 ? PATCH_VALUE_TYPES.U32 : PATCH_VALUE_TYPES.I32);
    const key = op === SET_F32 ? 'F32' : (op === SET_U32 ? 'U32' : 'I32');
    if (!valueTypes || typeof valueTypes !== 'object') return fallback;
    const provided = valueTypes[key];
    if (provided === undefined) return fallback;
    if (!Number.isInteger(provided) || provided < 1 || provided > 6) {
      throw new RangeError(`buildStatePatchTable: valueTypes.${key} must be an integer patch code in [1, 6], got ${String(provided)}`);
    }
    return provided;
  };
  for (const op of compiled.ops) {
    if (!Array.isArray(op)) continue;
    if (op[0] === SET_F32) table.push([op[1], codeFor(SET_F32), op[2]]);
    else if (op[0] === SET_U32) table.push([op[1], codeFor(SET_U32), op[2]]);
    else if (op[0] === SET_I32) table.push([op[1], codeFor(SET_I32), op[2]]);
    else if (op[0] === APPLY_STATE_PATCH && Array.isArray(op[2])) {
      for (const entry of op[2]) table.push([entry[0], entry[1], entry[2]]);
    }
  }
  return table;
}
