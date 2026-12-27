import {
  AIR_DIR_ENTRY_BYTES,
  AIR_FORMAT_VERSION,
  AIR_HEADER_BYTES,
  AIR_SECTION_ALIGN,
  ATTR_RECORD_BYTES,
  NODE_RECORD_BYTES,
  NODE_U32,
  NODE_FLAGS,
  SECTION_KIND,
  TEXT_SLOT_KIND,
  TEXT_SLOT_RECORD_BYTES,
} from './abi.mjs';
import { DIRTY } from './vnode-contract.mjs';
import {
  ALIGN,
  BOX_SIZING,
  BORDER_STYLE,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POINTER_EVENTS,
  POSITION,
  STYLE_STRIDE_U32,
  STYLE_U32,
  STYLE_U32_KIND,
  STYLE_FIELD_ENUM,
  TEXT_ALIGN,
  GRID_AUTO_FLOW,
  GRID_TRACK_KIND,
  TEXT_TRANSFORM,
  TRANSFORM_ORIGIN,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
} from './style-contract.mjs';
import {
  ANIMATION_FIELDS,
  ANIMATION_STYLE_FIELDS,
  BOX_EXTRAS_FIELDS,
  GRID_STYLE_FIELDS,
  GRID_TRACK_KIND_NAMES,
  TEXT_STROKE_COLOR_FIELDS,
  TEXT_STROKE_DEFAULT,
  TEXT_STROKE_FIELDS,
  TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD,
  TRANSFORM_ORIGIN_FIELDS,
  TRANSITION_DEFAULT,
  TRANSITION_FIELDS,
  validateAnimationRecord,
  validateAnimationRecords,
  validateAnimationStyleRecord,
  validateBoxExtrasRecord,
  validateClipBoxRecord,
  validateClipPathRecord,
  validateFilterChainRecord,
  validateFontVariantNumericRecord,
  validateGridStyleRecord,
  validateObjectFitRecord,
  validateObjectPositionRecord,
  validateResolvedClipPathRecord,
  validateTextStrokeRecord,
  validateTransformOriginRecord,
  validateTransitionRecord,
  validateTransitionRecords,
  validateTableStyleRecord,
  validateBackgroundSizeRecord,
  validateBackgroundPositionRecord,
} from './side-records.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS, QUAD_ATTRIB, RENDER_KIND } from './instance-layout.mjs';
import { PLATFORM_METHODS } from './platform-contract.mjs';
import { AUDIT_ENGINE_TAG, AUDIT_GLOBAL_NAME } from './diagnostics-contract.mjs';

function checkUniqueValues(obj, label, errors) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj) !== true) {
    errors.push(`${label} must be a frozen object`);
    return;
  }
  const vals = Object.values(obj);
  const seen = new Set();
  for (const v of vals) {
    if (!Number.isInteger(v)) errors.push(`${label} has non-integer value ${String(v)}`);
    if (seen.has(v)) errors.push(`${label} has duplicate value ${String(v)}`);
    seen.add(v);
  }
}

function checkEnumFromZero(obj, label, errors) {
  checkUniqueValues(obj, label, errors);
  const vals = Object.values(obj).sort((a, b) => a - b);
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] !== i) {
      errors.push(`${label} values must be contiguous 0..${vals.length - 1}, got ${vals.join(',')}`);
      break;
    }
  }
}

function checkBitmask(obj, label, errors) {
  checkUniqueValues(obj, label, errors);
  let union = 0;
  for (const v of Object.values(obj)) {
    if (v <= 0 || (v & (v - 1)) !== 0) {
      errors.push(`${label} bitmask value ${v} is not a single-bit power of two`);
    }
    union |= v;
  }
  for (const v of Object.values(obj)) {
    if ((v & ~union) !== 0) errors.push(`${label} bitmask overflow`);
  }
}

/**
 * 校验旁路侧表契约自身的自洽性（字段表、枚举映射、规范形接受度）。
 * 默认使用模块实际导出的常量；可选 overrides 仅供契约测试注入变异以覆盖
 * 负分支（生产路径 validateAllContracts 不传参数）。
 *
 * @param {{
 *   fields?: Record<string, readonly string[]>,
 *   boxExtrasFields?: readonly string[],
 *   transformOriginSlot?: string,
 *   trackKindNames?: Record<string, number>,
 *   validators?: Record<string, Function>,
 * }} [overrides]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateSideRecordContracts(overrides) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  const fields = opts.fields && typeof opts.fields === 'object' ? opts.fields : {};
  const fieldLists = {
    TEXT_STROKE_FIELDS: fields.TEXT_STROKE_FIELDS !== undefined ? fields.TEXT_STROKE_FIELDS : TEXT_STROKE_FIELDS,
    TEXT_STROKE_COLOR_FIELDS: fields.TEXT_STROKE_COLOR_FIELDS !== undefined ? fields.TEXT_STROKE_COLOR_FIELDS : TEXT_STROKE_COLOR_FIELDS,
    ANIMATION_FIELDS: fields.ANIMATION_FIELDS !== undefined ? fields.ANIMATION_FIELDS : ANIMATION_FIELDS,
    TRANSITION_FIELDS: fields.TRANSITION_FIELDS !== undefined ? fields.TRANSITION_FIELDS : TRANSITION_FIELDS,
    TRANSFORM_ORIGIN_FIELDS: fields.TRANSFORM_ORIGIN_FIELDS !== undefined ? fields.TRANSFORM_ORIGIN_FIELDS : TRANSFORM_ORIGIN_FIELDS,
    GRID_STYLE_FIELDS: fields.GRID_STYLE_FIELDS !== undefined ? fields.GRID_STYLE_FIELDS : GRID_STYLE_FIELDS,
  };
  const boxExtrasFields = opts.boxExtrasFields !== undefined ? opts.boxExtrasFields : BOX_EXTRAS_FIELDS;
  const transformOriginSlot = opts.transformOriginSlot !== undefined ? opts.transformOriginSlot : TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD;
  const trackKindNames = opts.trackKindNames !== undefined ? opts.trackKindNames : GRID_TRACK_KIND_NAMES;
  const injected = opts.validators && typeof opts.validators === 'object' ? opts.validators : {};
  const validators = {
    validateTextStrokeRecord,
    validateAnimationRecord,
    validateTransitionRecord,
    validateAnimationRecords,
    validateTransitionRecords,
    validateAnimationStyleRecord,
    validateTransformOriginRecord,
    validateGridStyleRecord,
    validateBoxExtrasRecord,
    validateClipPathRecord,
    validateResolvedClipPathRecord,
    validateClipBoxRecord,
    validateObjectFitRecord,
    validateObjectPositionRecord,
    validateFilterChainRecord,
    validateFontVariantNumericRecord,
    validateTableStyleRecord,
    validateBackgroundSizeRecord,
    validateBackgroundPositionRecord,
    ...injected,
  };
  const errors = [];

  for (const [name, list] of Object.entries(fieldLists)) {
    if (!Array.isArray(list)) {
      errors.push(`${name} must be an array`);
      continue;
    }
    if (new Set(list).size !== list.length) errors.push(`${name} has duplicate field names`);
    for (const field of list) {
      if (typeof field !== 'string' || field === '') errors.push(`${name} has a non-string or empty field name`);
    }
  }
  const boxList = Array.isArray(boxExtrasFields) ? boxExtrasFields : [];
  for (const required of ['textStroke', 'animation', 'transition', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap', 'boxShadow', 'textShadow', 'backgroundLayers', 'backgroundClip', 'textFillColor', 'resolvedClipPath', 'clipBox', 'objectFit', 'objectPosition', 'filter', 'backdropFilter', 'fontVariantNumeric', 'tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition']) {
    if (!boxList.includes(required)) errors.push(`BOX_EXTRAS_FIELDS must declare ${required}`);
  }
  if (transformOriginSlot !== 'transformOrigin' || boxList.includes(transformOriginSlot)) {
    errors.push('TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD must be the additive transformOrigin slot outside BOX_EXTRAS_FIELDS');
  }
  if (Array.isArray(fieldLists.TRANSITION_FIELDS) && Array.isArray(fieldLists.ANIMATION_FIELDS)) {
    if (!fieldLists.TRANSITION_FIELDS.includes('property')) errors.push('TRANSITION_FIELDS must include property');
    for (const field of fieldLists.TRANSITION_FIELDS) {
      if (field !== 'property' && !fieldLists.ANIMATION_FIELDS.includes(field)) {
        errors.push(`TRANSITION_FIELDS.${String(field)} must be shared with ANIMATION_FIELDS`);
      }
    }
  }
  const kindEntries = trackKindNames && typeof trackKindNames === 'object' ? Object.entries(trackKindNames) : [];
  const enumEntries = Object.entries(GRID_TRACK_KIND);
  const enumValues = new Set(Object.values(GRID_TRACK_KIND));
  if (kindEntries.length !== enumEntries.length) {
    errors.push('GRID_TRACK_KIND_NAMES must map GRID_TRACK_KIND 1:1');
  } else {
    const seenNames = new Set();
    const seenValues = new Set();
    for (const [enumKey, enumValue] of enumEntries) {
      const expectedName = enumKey.toLowerCase().replace(/_/g, '-');
      if (!Object.prototype.hasOwnProperty.call(trackKindNames, expectedName)) {
        errors.push(`GRID_TRACK_KIND_NAMES missing ${expectedName} for GRID_TRACK_KIND.${enumKey}`);
        continue;
      }
      seenNames.add(expectedName);
      if (trackKindNames[expectedName] !== enumValue) {
        errors.push(`GRID_TRACK_KIND_NAMES.${expectedName} does not match GRID_TRACK_KIND.${enumKey}`);
      }
      seenValues.add(trackKindNames[expectedName]);
    }
    if (seenValues.size !== enumValues.size) {
      errors.push('GRID_TRACK_KIND_NAMES must cover every GRID_TRACK_KIND value exactly once');
    }
    for (const key of Object.keys(trackKindNames)) {
      if (!seenNames.has(key)) errors.push(`GRID_TRACK_KIND_NAMES has unexpected entry ${key}`);
    }
  }
  const canonicalChecks = [
    ['validateTextStrokeRecord', 'rejects its canonical shape', () => validators.validateTextStrokeRecord(TEXT_STROKE_DEFAULT, { strict: true })],
    ['validateAnimationRecord', 'rejects its canonical shape', () => validators.validateAnimationRecord({ name: 'fade', duration: 1 }, { strict: true })],
    ['validateTransitionRecord', 'rejects TRANSITION_DEFAULT in strict mode', () => validators.validateTransitionRecord(TRANSITION_DEFAULT, { strict: true })],
    ['validateTransformOriginRecord', 'rejects its canonical { x, y } pair', () => validators.validateTransformOriginRecord({ x: 0, y: 0 }, { strict: true })],
    ['validateGridStyleRecord', 'rejects its canonical shape', () => validators.validateGridStyleRecord({ templateColumns: [{ type: 'length', unit: 'px', value: 100 }] }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical verbatim-string shape', () => validators.validateBoxExtrasRecord({ animation: 'fade 1s', transition: 'opacity .2s' }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical fontStyle shape', () => validators.validateBoxExtrasRecord({ fontStyle: 'italic' }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical typography keywords shape', () => validators.validateBoxExtrasRecord({ whiteSpace: 'break-spaces', wordBreak: 'keep-all', overflowWrap: 'anywhere' }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical shadow layers shape', () => validators.validateBoxExtrasRecord({ boxShadow: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 1 }, inset: false }], textShadow: [{ offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false }] }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical backgroundClip/textFillColor shape', () => validators.validateBoxExtrasRecord({ backgroundClip: 'text', textFillColor: [0, 0, 0, 0] }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical clip-path/resolved shape', () => validators.validateBoxExtrasRecord({ clipPath: { type: 'circle', radius: { type: 'length', value: 10, unit: 'px' }, position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } } }, resolvedClipPath: { type: 'circle', center: { x: 5, y: 5 }, radius: 10 }, clipBox: { x: 0, y: 0, w: 100, h: 40 } }, { strict: true })],
    ['validateClipPathRecord', 'rejects its canonical shape', () => validators.validateClipPathRecord({ type: 'polygon', fillRule: 'nonzero', points: [{ x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } }, { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } }, { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 100, unit: '%' } }] }, { strict: true })],
    ['validateResolvedClipPathRecord', 'rejects its canonical shape', () => validators.validateResolvedClipPathRecord({ type: 'circle', center: { x: 5, y: 5 }, radius: 10 }, { strict: true })],
    ['validateClipBoxRecord', 'rejects its canonical shape', () => validators.validateClipBoxRecord({ x: 0, y: 0, w: 100, h: 40 }, { strict: true })],
    ['validateAnimationRecords', 'rejects its canonical list shape', () => validators.validateAnimationRecords([{ name: 'fade', duration: 1 }, { name: 'spin', duration: 2 }], { strict: true })],
    ['validateTransitionRecords', 'rejects its canonical list shape', () => validators.validateTransitionRecords([{ property: 'opacity', duration: 0.2 }], { strict: true })],
    ['validateAnimationStyleRecord', 'rejects its canonical envelope shape', () => validators.validateAnimationStyleRecord({ animations: [{ name: 'fade', duration: 1 }], transitions: TRANSITION_DEFAULT }, { strict: true })],
    ['validateObjectFitRecord', 'rejects its canonical shape', () => validators.validateObjectFitRecord('cover', { strict: true })],
    ['validateObjectPositionRecord', 'rejects its canonical shape', () => validators.validateObjectPositionRecord('left top', { strict: true })],
    ['validateFilterChainRecord', 'rejects its canonical shape', () => validators.validateFilterChainRecord([{ type: 'blur', value: 2 }, { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 3, color: { r: 1, g: 0, b: 0, a: 1 } }], { strict: true })],
    ['validateFontVariantNumericRecord', 'rejects its canonical shape', () => validators.validateFontVariantNumericRecord(['tabular-nums'], { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical object-fit/filter/font-variant shape', () => validators.validateBoxExtrasRecord({ objectFit: 'cover', objectPosition: '50% 50%', filter: [{ type: 'blur', value: 2 }], backdropFilter: [], fontVariantNumeric: ['tabular-nums'] }, { strict: true })],
    ['validateBoxExtrasRecord', 'rejects its canonical table style and background token shape', () => validators.validateBoxExtrasRecord({ tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide', backgroundSize: 'cover', backgroundPosition: 'center top' }, { strict: true })],
    ['validateTableStyleRecord', 'rejects its canonical shape', () => validators.validateTableStyleRecord({ tableLayout: 'auto', borderCollapse: 'separate', borderSpacing: '0px', captionSide: 'top', emptyCells: 'show' }, { strict: true })],
    ['validateBackgroundSizeRecord', 'rejects its canonical shape', () => validators.validateBackgroundSizeRecord('100px 50%', { strict: true })],
    ['validateBackgroundPositionRecord', 'rejects its canonical shape', () => validators.validateBackgroundPositionRecord('right 10px bottom 20px', { strict: true })],
  ];
  for (const [fnName, message, run] of canonicalChecks) {
    let result;
    try {
      result = run();
    } catch {
      result = { ok: false };
    }
    if (!result || result.ok !== true) errors.push(`${fnName} ${message}`);
  }
  return { ok: errors.length === 0, errors };
}

export function validateAllContracts() {
  const errors = [];

  if (AIR_FORMAT_VERSION !== 2) errors.push('AIR_FORMAT_VERSION must be 2');
  if (AIR_HEADER_BYTES !== 16) errors.push('AIR_HEADER_BYTES must be 16');
  if (AIR_DIR_ENTRY_BYTES !== 24) errors.push('AIR_DIR_ENTRY_BYTES must be 24');
  if (AIR_SECTION_ALIGN !== 8) errors.push('AIR_SECTION_ALIGN must be 8');

  checkUniqueValues(SECTION_KIND, 'SECTION_KIND', errors);
  checkUniqueValues(TEXT_SLOT_KIND, 'TEXT_SLOT_KIND', errors);
  checkBitmask(NODE_FLAGS, 'NODE_FLAGS', errors);
  checkBitmask(DIRTY, 'DIRTY', errors);
  checkUniqueValues(RENDER_KIND, 'RENDER_KIND', errors);

  for (const [name, en] of Object.entries({
    DISPLAY, POSITION, UNIT, OVERFLOW, FLEX_DIRECTION, FLEX_WRAP, ALIGN, JUSTIFY,
    TEXT_ALIGN, WHITE_SPACE, TEXT_TRANSFORM, VISIBILITY, POINTER_EVENTS, BOX_SIZING, BORDER_STYLE,
    TRANSFORM_ORIGIN, GRID_AUTO_FLOW, GRID_TRACK_KIND,
  })) {
    checkEnumFromZero(en, name, errors);
  }

  // 旁路侧表 shape 契约（text-stroke / animation / transition / transform-origin /
  // grid）：字段表、枚举映射与规范形接受度自检；真实记录仍由调用方校验。
  const side = validateSideRecordContracts();
  for (const e of side.errors) errors.push(e);

  const styleIndices = Object.values(STYLE_U32);
  if (styleIndices.length !== STYLE_STRIDE_U32) {
    errors.push(`STYLE_U32 must define ${STYLE_STRIDE_U32} fields, got ${styleIndices.length}`);
  }
  const seenIdx = new Set();
  for (const [name, idx] of Object.entries(STYLE_U32)) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= STYLE_STRIDE_U32) {
      errors.push(`STYLE_U32.${name}=${String(idx)} out of range [0, ${STYLE_STRIDE_U32})`);
    } else if (seenIdx.has(idx)) {
      errors.push(`STYLE_U32.${name} duplicate index ${idx}`);
    }
    seenIdx.add(idx);
    const kind = STYLE_U32_KIND[name];
    if (!['enum', 'unit', 'float', 'int32', 'ref', 'u32'].includes(kind)) {
      errors.push(`STYLE_U32_KIND.${name} missing or invalid (${String(kind)})`);
    }
    if (kind === 'enum' || kind === 'unit') {
      const en = STYLE_FIELD_ENUM[name];
      if (!en) {
        errors.push(`STYLE_FIELD_ENUM.${name} missing for enum/unit field`);
      }
    }
  }
  if (STYLE_U32.DISPLAY !== 0) errors.push('STYLE_U32.DISPLAY must be 0');
  for (let i = 0; i < STYLE_STRIDE_U32; i++) {
    if (!seenIdx.has(i)) errors.push(`STYLE_U32 missing slot index ${i}`);
  }

  if (NODE_RECORD_BYTES !== 40) errors.push('NODE_RECORD_BYTES must be 40');
  const nodeIdx = new Set();
  for (const [k, v] of Object.entries(NODE_U32)) {
    if (!Number.isInteger(v) || v < 0 || v >= NODE_RECORD_BYTES / 4 || nodeIdx.has(v)) {
      errors.push(`NODE_U32.${k} invalid slot ${String(v)}`);
    }
    nodeIdx.add(v);
  }
  if (ATTR_RECORD_BYTES !== 8) errors.push('ATTR_RECORD_BYTES must be 8');
  if (TEXT_SLOT_RECORD_BYTES !== 16) errors.push('TEXT_SLOT_RECORD_BYTES must be 16');

  if (INSTANCE_STRIDE_FLOATS !== 40 || INSTANCE_STRIDE_BYTES !== 160) {
    errors.push('INSTANCE_STRIDE_FLOATS/BYTES must be 40/160');
  }
  if (INSTANCE_ATTRIBS.length !== 10) {
    errors.push(`INSTANCE_ATTRIBS must have 10 entries, got ${INSTANCE_ATTRIBS.length}`);
  }
  const locs = new Set();
  const intervals = [];
  let maxEnd = 0;
  for (const a of INSTANCE_ATTRIBS) {
    if (locs.has(a.location)) errors.push(`duplicate instance attrib location ${a.location}`);
    locs.add(a.location);
    if (a.divisor !== 1) errors.push(`${a.name}.divisor must be 1`);
    if (a.size !== 4) errors.push(`${a.name}.size must be 4`);
    intervals.push({ name: a.name, start: a.offsetFloats, end: a.offsetFloats + a.size });
    maxEnd = Math.max(maxEnd, a.offsetFloats + a.size);
  }
  intervals.sort((x, y) => x.start - y.start);
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].start < intervals[i - 1].end) {
      errors.push(`INSTANCE_ATTRIBS ${intervals[i - 1].name} and ${intervals[i].name} overlap`);
    }
  }
  if (maxEnd > INSTANCE_STRIDE_FLOATS) {
    errors.push(`INSTANCE_ATTRIBS max offset+size ${maxEnd} exceeds stride ${INSTANCE_STRIDE_FLOATS}`);
  }
  if (QUAD_ATTRIB.location !== 0 || QUAD_ATTRIB.divisor !== 0 || QUAD_ATTRIB.size !== 2) {
    errors.push('QUAD_ATTRIB must be location 0, size 2, divisor 0');
  }

  if (new Set(PLATFORM_METHODS).size !== PLATFORM_METHODS.length) {
    errors.push('PLATFORM_METHODS contains duplicates');
  }
  if (AUDIT_GLOBAL_NAME !== '__audit' || AUDIT_ENGINE_TAG !== 'air-native') {
    errors.push('diagnostics global name / engine tag mismatch');
  }

  return { ok: errors.length === 0, errors };
}
