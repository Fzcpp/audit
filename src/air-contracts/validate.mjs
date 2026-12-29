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
  CLIP_GEOMETRY_FIELDS,
  GRID_STYLE_FIELDS,
  GRID_TRACK_KIND_NAMES,
  RETIRED_BOX_EXTRAS_FIELDS,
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
  validateClipGeometryRecord,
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

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeEntries(obj) {
  try {
    return { ok: true, entries: Object.entries(obj) };
  } catch {
    return { ok: false, entries: [] };
  }
}

function safeValues(obj) {
  try {
    return { ok: true, values: Object.values(obj) };
  } catch {
    return { ok: false, values: [] };
  }
}

function isObjectLike(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeIsArray(v) {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function safeIsFrozen(obj) {
  try {
    return Object.isFrozen(obj);
  } catch {
    return false;
  }
}

function describeNonInteger(v) {
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint' || typeof v === 'boolean' || v === null || v === undefined) {
    return String(v);
  }
  return typeof v === 'object' ? '[object]' : typeof v;
}

function checkUniqueValues(obj, label, errors) {
  if (!isObjectLike(obj) || safeIsFrozen(obj) !== true) {
    errors.push(`${label} must be a frozen object`);
    return;
  }
  const got = safeValues(obj);
  if (!got.ok) {
    errors.push(`${label} values are not readable`);
    return;
  }
  const seen = new Set();
  for (const v of got.values) {
    if (!Number.isInteger(v)) errors.push(`${label} has non-integer value ${describeNonInteger(v)}`);
    if (seen.has(v)) errors.push(`${label} has duplicate value ${describeNonInteger(v)}`);
    seen.add(v);
  }
}

function checkEnumFromZero(obj, label, errors) {
  checkUniqueValues(obj, label, errors);
  const got = safeValues(obj);
  if (!got.ok) return;
  const vals = [...got.values].sort((a, b) => {
    const av = typeof a === 'number' && Number.isFinite(a) ? a : Number.POSITIVE_INFINITY;
    const bv = typeof b === 'number' && Number.isFinite(b) ? b : Number.POSITIVE_INFINITY;
    return av - bv;
  });
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] !== i) {
      errors.push(`${label} values must be contiguous 0..${vals.length - 1}, got ${vals.map(describeNonInteger).join(',')}`);
      break;
    }
  }
}

function checkBitmask(obj, label, errors) {
  checkUniqueValues(obj, label, errors);
  const got = safeValues(obj);
  if (!got.ok) return;
  let union = 0;
  for (const v of got.values) {
    if (!Number.isInteger(v) || v <= 0 || (v & (v - 1)) !== 0) {
      errors.push(`${label} bitmask value ${describeNonInteger(v)} is not a single-bit power of two`);
      continue;
    }
    union |= v;
  }
  for (const v of got.values) {
    if (!Number.isInteger(v) || v <= 0) continue;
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
  const errors = [];
  let opts = {};
  if (overrides !== undefined && overrides !== null) {
    if (!isObjectLike(overrides)) {
      errors.push('overrides must be an object when provided');
    } else {
      opts = overrides;
    }
  }
  const optFields = isObjectLike(opts) ? safeGet(opts, 'fields') : { ok: true, value: undefined };
  const fieldsMalformed = optFields.ok && optFields.value !== undefined && !isObjectLike(optFields.value);
  const fieldsRaw = optFields.ok && isObjectLike(optFields.value) ? optFields.value : {};
  if (!optFields.ok) errors.push('overrides.fields is not readable');
  else if (fieldsMalformed) errors.push('overrides.fields is not readable');
  const fieldListNames = [
    'TEXT_STROKE_FIELDS',
    'TEXT_STROKE_COLOR_FIELDS',
    'ANIMATION_FIELDS',
    'TRANSITION_FIELDS',
    'TRANSFORM_ORIGIN_FIELDS',
    'GRID_STYLE_FIELDS',
  ];
  const fieldDefaults = {
    TEXT_STROKE_FIELDS,
    TEXT_STROKE_COLOR_FIELDS,
    ANIMATION_FIELDS,
    TRANSITION_FIELDS,
    TRANSFORM_ORIGIN_FIELDS,
    GRID_STYLE_FIELDS,
  };
  const fieldLists = {};
  const fieldListUnreadable = new Set();
  for (const name of fieldListNames) {
    const got = isObjectLike(fieldsRaw) ? safeGet(fieldsRaw, name) : { ok: true, value: undefined };
    if (!got.ok) {
      fieldLists[name] = undefined;
      fieldListUnreadable.add(name);
      errors.push(`${name} is not readable`);
    } else {
      fieldLists[name] = got.value !== undefined ? got.value : fieldDefaults[name];
    }
  }
  const boxGot = safeGet(opts, 'boxExtrasFields');
  const boxExtrasFields = boxGot.ok && boxGot.value !== undefined ? boxGot.value : BOX_EXTRAS_FIELDS;
  if (!boxGot.ok) errors.push('overrides.boxExtrasFields is not readable');
  const tosGot = safeGet(opts, 'transformOriginSlot');
  const transformOriginSlot = tosGot.ok && tosGot.value !== undefined ? tosGot.value : TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD;
  if (!tosGot.ok) errors.push('overrides.transformOriginSlot is not readable');
  const trackGot = safeGet(opts, 'trackKindNames');
  const trackKindNames = trackGot.ok && trackGot.value !== undefined ? trackGot.value : GRID_TRACK_KIND_NAMES;
  if (!trackGot.ok) errors.push('overrides.trackKindNames is not readable');
  const validatorsGot = safeGet(opts, 'validators');
  const validatorsMalformed = validatorsGot.ok && validatorsGot.value !== undefined && !isObjectLike(validatorsGot.value);
  const injectedRaw = validatorsGot.ok && isObjectLike(validatorsGot.value) ? validatorsGot.value : {};
  if (!validatorsGot.ok || validatorsMalformed) errors.push('overrides.validators is not readable');
  const defaults = {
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
    validateClipGeometryRecord,
    validateResolvedClipPathRecord,
    validateClipBoxRecord,
    validateObjectFitRecord,
    validateObjectPositionRecord,
    validateFilterChainRecord,
    validateFontVariantNumericRecord,
    validateTableStyleRecord,
    validateBackgroundSizeRecord,
    validateBackgroundPositionRecord,
  };
  const validators = { ...defaults };
  {
    const injEntries = safeEntries(injectedRaw);
    if (!injEntries.ok) errors.push('overrides.validators is not readable');
    else {
      for (const [key, value] of injEntries.entries) {
        if (Object.prototype.hasOwnProperty.call(defaults, key)) validators[key] = value;
      }
    }
  }

  for (const name of fieldListNames) {
    if (fieldListUnreadable.has(name)) continue;
    const list = fieldLists[name];
    if (!safeIsArray(list)) {
      errors.push(`${name} must be an array`);
      continue;
    }
    let items;
    try {
      items = [...list];
    } catch {
      errors.push(`${name} is not readable`);
      continue;
    }
    if (new Set(items).size !== items.length) errors.push(`${name} has duplicate field names`);
    for (const field of items) {
      if (typeof field !== 'string' || field === '') errors.push(`${name} has a non-string or empty field name`);
    }
  }
  const boxIsArray = safeIsArray(boxExtrasFields);
  let boxList = [];
  if (boxIsArray) {
    try {
      boxList = [...boxExtrasFields];
    } catch {
      boxList = [];
      errors.push('BOX_EXTRAS_FIELDS is not readable');
    }
  }
  for (const required of ['textStroke', 'animation', 'transition', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap', 'boxShadow', 'textShadow', 'backgroundLayers', 'backgroundClip', 'textFillColor', 'clipPath', 'objectFit', 'objectPosition', 'filter', 'backdropFilter', 'fontVariantNumeric']) {
    if (!boxList.includes(required)) errors.push(`BOX_EXTRAS_FIELDS must declare ${required}`);
  }
  for (const retired of RETIRED_BOX_EXTRAS_FIELDS) {
    if (boxList.includes(retired)) errors.push(`BOX_EXTRAS_FIELDS must not declare retired ${retired}`);
  }
  if (!tosGot.ok || transformOriginSlot !== 'transformOrigin' || (boxIsArray && boxList.includes(transformOriginSlot))) {
    errors.push('TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD must be the additive transformOrigin slot outside BOX_EXTRAS_FIELDS');
  }
  if (safeIsArray(fieldLists.TRANSITION_FIELDS) && safeIsArray(fieldLists.ANIMATION_FIELDS)) {
    let transitionItems;
    let animationItems;
    try {
      transitionItems = [...fieldLists.TRANSITION_FIELDS];
    } catch {
      transitionItems = null;
    }
    try {
      animationItems = [...fieldLists.ANIMATION_FIELDS];
    } catch {
      animationItems = null;
    }
    if (transitionItems === null || animationItems === null) {
      errors.push('TRANSITION_FIELDS/ANIMATION_FIELDS are not readable');
    } else {
      const animationSet = new Set(animationItems);
      if (!transitionItems.includes('property')) errors.push('TRANSITION_FIELDS must include property');
      for (const field of transitionItems) {
        if (field !== 'property' && !animationSet.has(field)) {
          const label = typeof field === 'string' ? field : describeNonInteger(field);
          errors.push(`TRANSITION_FIELDS.${label} must be shared with ANIMATION_FIELDS`);
        }
      }
    }
  }
  const trackEntriesGot = isObjectLike(trackKindNames) ? safeEntries(trackKindNames) : { ok: false, entries: [] };
  const kindEntries = trackEntriesGot.ok ? trackEntriesGot.entries : [];
  const enumEntries = Object.entries(GRID_TRACK_KIND);
  const enumValues = new Set(Object.values(GRID_TRACK_KIND));
  if (!trackEntriesGot.ok) {
    errors.push('GRID_TRACK_KIND_NAMES is not readable');
  } else if (kindEntries.length !== enumEntries.length) {
    errors.push('GRID_TRACK_KIND_NAMES must map GRID_TRACK_KIND 1:1');
  } else {
    const seenNames = new Set();
    const seenValues = new Set();
    let valuesUnreadable = false;
    for (const [enumKey, enumValue] of enumEntries) {
      const expectedName = enumKey.toLowerCase().replace(/_/g, '-');
      if (!safeHasOwn(trackKindNames, expectedName)) {
        errors.push(`GRID_TRACK_KIND_NAMES missing ${expectedName} for GRID_TRACK_KIND.${enumKey}`);
        continue;
      }
      seenNames.add(expectedName);
      const gotValue = safeGet(trackKindNames, expectedName);
      if (!gotValue.ok) {
        valuesUnreadable = true;
        errors.push(`GRID_TRACK_KIND_NAMES.${expectedName} is not readable`);
        continue;
      }
      const actual = gotValue.value;
      if (typeof actual !== 'number' || !Number.isInteger(actual) || actual !== enumValue) {
        errors.push(`GRID_TRACK_KIND_NAMES.${expectedName} does not match GRID_TRACK_KIND.${enumKey}`);
      }
      seenValues.add(actual);
    }
    if (valuesUnreadable || seenValues.size !== enumValues.size) {
      errors.push('GRID_TRACK_KIND_NAMES must cover every GRID_TRACK_KIND value exactly once');
    }
    for (const [key] of kindEntries) {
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
    ['validateBoxExtrasRecord', 'rejects its canonical clip-path shape', () => validators.validateBoxExtrasRecord({ clipPath: { type: 'circle', radius: { type: 'length', value: 10, unit: 'px' }, position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } } } }, { strict: true })],
    ['validateClipGeometryRecord', 'rejects its canonical clip geometry shape', () => validators.validateClipGeometryRecord({ resolvedClipPath: { type: 'circle', center: { x: 5, y: 5 }, radius: 10 }, clipBox: { x: 0, y: 0, w: 100, h: 40 } }, { strict: true })],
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
    let okValue = false;
    if (result && typeof result === 'object') {
      const got = safeGet(result, 'ok');
      okValue = got.ok && got.value === true;
    }
    if (!okValue) errors.push(`${fnName} ${message}`);
  }
  // M240: retired BoxExtras fields must fail closed in strict mode while the
  // computed clip-geometry channel closes against CLIP_GEOMETRY_FIELDS.
  for (const retired of RETIRED_BOX_EXTRAS_FIELDS) {
    let rejected = false;
    try {
      rejected = validators.validateBoxExtrasRecord({ [retired]: null }, { strict: true }).ok === false;
    } catch {
      rejected = false;
    }
    if (!rejected) errors.push(`validateBoxExtrasRecord must reject retired field ${retired} in strict mode`);
  }
  if (!safeIsArray(CLIP_GEOMETRY_FIELDS) || !CLIP_GEOMETRY_FIELDS.includes('resolvedClipPath') || !CLIP_GEOMETRY_FIELDS.includes('clipBox')) {
    errors.push('CLIP_GEOMETRY_FIELDS must declare resolvedClipPath and clipBox');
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

  if (INSTANCE_STRIDE_FLOATS !== 44 || INSTANCE_STRIDE_BYTES !== 176) {
    errors.push('INSTANCE_STRIDE_FLOATS/BYTES must be 44/176');
  }
  if (INSTANCE_ATTRIBS.length !== 11) {
    errors.push(`INSTANCE_ATTRIBS must have 11 entries, got ${INSTANCE_ATTRIBS.length}`);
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
