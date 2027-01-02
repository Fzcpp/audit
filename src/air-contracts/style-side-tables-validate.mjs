/**
 * StyleRecord v2 side-table validation: structured error collectors,
 * the strict row validator and the validating `addSideRow` entry point.
 * Split out of the original single-module side-tables implementation so
 * the runtime resolver/emitter never statically pulls the (large)
 * validator/schema code into the wx engine bundle.
 * Collectors return structured string errors for invalid side-table data;
 * exceptional read failures (revoked proxies, throwing getters or traps,
 * internal validator errors) throw a TypeError carrying `cause` per
 * ADR-037 zero fallback. validateSideRow throws TypeError for shape
 * problems and RangeError for out-of-range values.
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: zero host
 * imports, zero DOM dependency, zero host encoding globals.
 */

import {
  SIDE_TABLES_V2_MAX_CHILDREN,
  SIDE_TABLES_V2_MAX_ROWS_PER_TABLE,
  SIDE_TABLES_V2_MAX_TRACK_DEPTH,
  SIDE_TABLE_INDEX,
  SIDE_TABLE_KIND,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_LINE_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  SIDE_V2_FLEX_BASIS_KIND,
  addSideRowRuntime,
} from './style-side-tables-core.mjs';
// ---- Shared sub-shapes (canonical JS forms; all fields always present) ----
// length:      { value: f32, unit: SIDE_V2_UNIT code }   (unit 0 = unset, value 0)
//   Phase B completeness: unit 8 (linear) lengths additionally carry
//   pxTerm (f32 px constant) and read value = pct coefficient; unit 9
//   (ch) lengths carry value = ch count. All other units carry no pxTerm.
// angle:       { value: f32, unit: SIDE_V2_ANGLE_UNIT code }
// color:       [r, g, b, a] f32 channels in 0..1
// lengthPair:  { x: length, y: length }
// axisPosition:{ kind: 0 unset | 1 keyword | 2 length | 3 edge+offset, keyword, unit, value }
// radius:      { kind: 0 unset | 1 length | 2 keyword, keyword, unit, value }
//   keyword-kind axes/radii carry unit 0 and value 0; length-kind carry
//   keyword 0; unset carries all zeros. Edge+offset axes carry keyword =
//   edge code plus unit/value = offset length. Validators enforce this.

const LENGTH_FIELDS = Object.freeze(['value', 'unit', 'pxTerm']);
const AXIS_FIELDS = Object.freeze(['kind', 'keyword', 'unit', 'value', 'pxTerm']);
const LENGTH_PAIR_FIELDS = Object.freeze(['x', 'y']);

// ---------------------------------------------------------------------------
// Direct field reads (ADR-037: no swallow catches, no fallback values)
// ---------------------------------------------------------------------------

const OWN = Object.prototype.hasOwnProperty;
const OBJECT_PROTO = Object.prototype;
const U32_MAX = 4294967295;
const I32_MIN = -2147483648;
const I32_MAX = 2147483647;

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === OBJECT_PROTO || proto === null;
}

function safeIsArray(value) {
  return Array.isArray(value);
}

function safeGet(obj, key) {
  return { ok: true, value: obj[key] };
}

function safeOwnKeys(obj) {
  return Object.keys(obj);
}

function safeArrayLength(value) {
  const res = safeGet(value, 'length');
  if (!Number.isInteger(res.value) || res.value < 0) return -1;
  return res.value;
}

function describeValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') {
    return String(value);
  }
  if (type === 'string') {
    const clipped = value.length > 48 ? `${value.slice(0, 48)}...` : value;
    return JSON.stringify(clipped);
  }
  if (type === 'symbol') return 'symbol';
  if (type === 'function') return 'function';
  if (safeIsArray(value)) return 'array';
  return 'object';
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isU32Code(value) {
  return Number.isInteger(value) && value >= 0 && value <= U32_MAX;
}

function isEnumCode(value, table) {
  return Number.isInteger(value) && value >= 0 && tableValuesOf(table).has(value);
}

const tableValueCache = new WeakMap();
function tableValuesOf(table) {
  let cached = tableValueCache.get(table);
  if (cached === undefined) {
    cached = new Set(Object.values(table));
    tableValueCache.set(table, cached);
  }
  return cached;
}

function checkUnknownFields(record, allowed, label, errors) {
  const keys = safeOwnKeys(record);
  for (const key of keys) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} is not a declared field`);
  }
}

function readField(record, field) {
  return safeGet(record, field);
}

// ---------------------------------------------------------------------------
// Row validators (collectors). Each pushes structured string errors.
// ---------------------------------------------------------------------------

function validateFinite(record, field, label, errors, rule) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  const value = res.value;
  if (!isFiniteNumber(value)) {
    errors.push(`${label}.${field} must be a finite number, got ${describeValue(value)}`);
    return;
  }
  if (rule) rule(value, `${label}.${field}`, errors);
}

function validateU32(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isU32Code(res.value)) {
    errors.push(`${label}.${field} must be a u32 integer, got ${describeValue(res.value)}`);
  }
}

function validateBool(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (typeof res.value !== 'boolean') {
    errors.push(`${label}.${field} must be a boolean, got ${describeValue(res.value)}`);
  }
}

function validateEnum(record, field, label, errors, table) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isEnumCode(res.value, table)) {
    errors.push(`${label}.${field} must be a known enum code, got ${describeValue(res.value)}`);
  }
}

function validateColorValue(value, label, errors) {
  if (!safeIsArray(value)) {
    errors.push(`${label} must be an [r, g, b, a] color array, got ${describeValue(value)}`);
    return;
  }
  const length = safeArrayLength(value);
  if (length !== 4) {
    errors.push(`${label} must contain exactly 4 channels, got length ${length}`);
    return;
  }
  for (let i = 0; i < 4; i += 1) {
    const ch = safeGet(value, i);
    if (!ch.ok) {
      errors.push(`${label}[${i}] could not be read`);
    } else if (!isFiniteNumber(ch.value) || ch.value < 0 || ch.value > 1) {
      errors.push(`${label}[${i}] must be a finite number in [0, 1], got ${describeValue(ch.value)}`);
    }
  }
}

function validateColor(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateColorValue(res.value, `${label}.${field}`, errors);
}

function validateLengthValue(value, label, errors, unitTable) {
  const table = unitTable === 'angle' ? SIDE_V2_ANGLE_UNIT : SIDE_V2_UNIT;
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { value, unit } length, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, LENGTH_FIELDS, label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  const pxTermRes = safeGet(value, 'pxTerm');
  let unit = null;
  if (unitRes.ok) {
    if (!isEnumCode(unitRes.value, table)) {
      errors.push(`${label}.unit must be a known unit code, got ${describeValue(unitRes.value)}`);
    } else {
      unit = unitRes.value;
    }
  }
  if (valueRes.ok) {
    if (!isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
    } else if (unit !== null && unit === 0 && valueRes.value !== 0) {
      errors.push(`${label}.value must be 0 when unit is unset (0)`);
    }
  }
  // pxTerm is part of the canonical length shape only for unit 8 (linear);
  // every other unit (and pre-completeness rows without the field, treated
  // as pxTerm 0 by the codec) must not carry a nonzero constant term.
  if (pxTermRes.ok && pxTermRes.value !== undefined) {
    if (!isFiniteNumber(pxTermRes.value)) {
      errors.push(`${label}.pxTerm must be a finite number, got ${describeValue(pxTermRes.value)}`);
    } else if (unit !== null && unit !== SIDE_V2_UNIT.linear && pxTermRes.value !== 0) {
      errors.push(`${label}.pxTerm must be 0 unless unit is linear (8)`);
    }
  }
  if (unit === SIDE_V2_UNIT.linear && (!pxTermRes.ok || pxTermRes.value === undefined)) {
    errors.push(`${label}.pxTerm must be present for linear lengths`);
  }
}

function validateLength(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateLengthValue(res.value, `${label}.${field}`, errors, 'length');
}

function validateAngle(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateLengthValue(res.value, `${label}.${field}`, errors, 'angle');
}

function validateLengthPair(record, field, label, errors) {
  const pairLabel = `${label}.${field}`;
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  if (!isPlainRecord(res.value)) {
    errors.push(`${pairLabel} must be a plain { x, y } length pair, got ${describeValue(res.value)}`);
    return;
  }
  checkUnknownFields(res.value, LENGTH_PAIR_FIELDS, pairLabel, errors);
  for (const axis of LENGTH_PAIR_FIELDS) {
    const axisRes = readField(res.value, axis, pairLabel, errors);
    if (axisRes.ok) validateLengthValue(axisRes.value, `${pairLabel}.${axis}`, errors, 'length');
  }
}

function validateAxisValue(value, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { kind, keyword, unit, value } axis position, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, AXIS_FIELDS, label, errors);
  const kindRes = readField(value, 'kind', label, errors);
  const keywordRes = readField(value, 'keyword', label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  const pxTermRes = safeGet(value, 'pxTerm');
  let kind = null;
  if (kindRes.ok) {
    if (!Number.isInteger(kindRes.value) || kindRes.value < 0 || kindRes.value > 3) {
      errors.push(`${label}.kind must be 0 (unset), 1 (keyword), 2 (length) or 3 (edge+offset), got ${describeValue(kindRes.value)}`);
    } else {
      kind = kindRes.value;
    }
  }
  if (keywordRes.ok && !isEnumCode(keywordRes.value, SIDE_V2_POSITION_KEYWORD) && keywordRes.value !== 0) {
    errors.push(`${label}.keyword must be 0 or a known position keyword code, got ${describeValue(keywordRes.value)}`);
  }
  if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
    errors.push(`${label}.unit must be a known length unit code, got ${describeValue(unitRes.value)}`);
  }
  if (valueRes.ok && !isFiniteNumber(valueRes.value)) {
    errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
  }
  if (pxTermRes.ok && pxTermRes.value !== undefined) {
    if (!isFiniteNumber(pxTermRes.value)) {
      errors.push(`${label}.pxTerm must be a finite number, got ${describeValue(pxTermRes.value)}`);
    } else if (!(unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear) && pxTermRes.value !== 0) {
      errors.push(`${label}.pxTerm must be 0 unless unit is linear (8)`);
    }
  }
  if (kind !== null && keywordRes.ok && unitRes.ok && valueRes.ok) {
    if (kind === 0 && (keywordRes.value !== 0 || unitRes.value !== 0 || valueRes.value !== 0)) {
      errors.push(`${label} unset axis must carry keyword 0, unit 0 and value 0`);
    } else if (kind === 1 && !(keywordRes.value >= 1 && unitRes.value === 0 && valueRes.value === 0)) {
      errors.push(`${label} keyword axis must carry a keyword code with unit 0 and value 0`);
    } else if (kind === 2 && !(keywordRes.value === 0 && unitRes.value >= 1)) {
      errors.push(`${label} length axis must carry keyword 0 and a length unit code`);
    } else if (kind === 3 && !(keywordRes.value >= 1 && unitRes.value >= 1)) {
      errors.push(`${label} edge+offset axis must carry a keyword edge code and a length unit code`);
    }
  }
}

function validateAxis(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateAxisValue(res.value, `${label}.${field}`, errors);
}

function validateRadiusValue(value, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { kind, keyword, unit, value } radius, got ${describeValue(value)}`);
    return;
  }
  checkUnknownFields(value, AXIS_FIELDS, label, errors);
  const kindRes = readField(value, 'kind', label, errors);
  const keywordRes = readField(value, 'keyword', label, errors);
  const unitRes = readField(value, 'unit', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  const pxTermRes = safeGet(value, 'pxTerm');
  if (pxTermRes.ok && pxTermRes.value !== undefined) {
    if (!isFiniteNumber(pxTermRes.value)) {
      errors.push(`${label}.pxTerm must be a finite number, got ${describeValue(pxTermRes.value)}`);
    } else if (!(unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear) && pxTermRes.value !== 0) {
      errors.push(`${label}.pxTerm must be 0 unless unit is linear (8)`);
    }
  }
  if (keywordRes.ok && !isEnumCode(keywordRes.value, SIDE_V2_CLIP_RADIUS_KEYWORD) && keywordRes.value !== 0) {
    errors.push(`${label}.keyword must be 0 or a known radius keyword code, got ${describeValue(keywordRes.value)}`);
  }
  if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
    errors.push(`${label}.unit must be a known length unit code, got ${describeValue(unitRes.value)}`);
  }
  if (valueRes.ok) {
    if (!isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
    } else if (valueRes.value < 0 && !(unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear)) {
      errors.push(`${label}.value must be non-negative for radius lengths`);
    }
  }
  if (!kindRes.ok) return;
  const kind = kindRes.value;
  if (!Number.isInteger(kind) || kind < 0 || kind > 2) {
    errors.push(`${label}.kind must be 0 (unset), 1 (length) or 2 (keyword), got ${describeValue(kind)}`);
    return;
  }
  if (keywordRes.ok && unitRes.ok && valueRes.ok) {
    if (kind === 0 && (keywordRes.value !== 0 || unitRes.value !== 0 || valueRes.value !== 0)) {
      errors.push(`${label} unset radius must carry keyword 0, unit 0 and value 0`);
    } else if (kind === 1 && !(keywordRes.value === 0 && unitRes.value >= 1)) {
      errors.push(`${label} length radius must carry keyword 0 and a length unit code`);
    } else if (kind === 2 && !(keywordRes.value >= 1 && unitRes.value === 0 && valueRes.value === 0)) {
      errors.push(`${label} keyword radius must carry a keyword code with unit 0 and value 0`);
    }
  }
}

function validateRadius(record, field, label, errors) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return;
  validateRadiusValue(res.value, `${label}.${field}`, errors);
}

function readChildArray(record, field, label, errors, min, max) {
  const res = readField(record, field, label, errors);
  if (!res.ok) return null;
  const fieldLabel = `${label}.${field}`;
  if (!safeIsArray(res.value)) {
    errors.push(`${fieldLabel} must be an array, got ${describeValue(res.value)}`);
    return null;
  }
  const length = safeArrayLength(res.value);
  if (length < 0) {
    errors.push(`${fieldLabel} length could not be read`);
    return null;
  }
  if (length < min) {
    errors.push(`${fieldLabel} must contain at least ${min} entries, got ${length}`);
    return null;
  }
  if (length > max) {
    errors.push(`${fieldLabel} has ${length} entries, exceeding the supported limit ${max}`);
    return null;
  }
  return { list: res.value, length, fieldLabel };
}

function validateGradientStop(stop, label, errors) {
  if (!isPlainRecord(stop)) {
    errors.push(`${label} must be a plain gradient stop object, got ${describeValue(stop)}`);
    return;
  }
  checkUnknownFields(stop, ['offset', 'color'], label, errors);
  validateLength(stop, 'offset', label, errors);
  validateColor(stop, 'color', label, errors);
}

function validateGradientsRow(row, label, errors) {
  validateEnum(row, 'kind', label, errors, SIDE_V2_GRADIENT_KIND);
  validateAngle(row, 'angle', label, errors);
  validateLengthPair(row, 'center', label, errors);
  validateLengthPair(row, 'end', label, errors);
  validateEnum(row, 'shape', label, errors, SIDE_V2_GRADIENT_SHAPE);
  validateEnum(row, 'sizeKind', label, errors, SIDE_V2_GRADIENT_SIZE);
  validateLength(row, 'sizeX', label, errors);
  validateLength(row, 'sizeY', label, errors);
  const sizeKindRes = safeGet(row, 'sizeKind');
  if (sizeKindRes.ok && sizeKindRes.value === SIDE_V2_GRADIENT_SIZE.explicit) {
    validateLengthValue(readField(row, 'sizeX', label, errors).value, `${label}.sizeX`, errors, 'length');
  }
  const stops = readChildArray(row, 'stops', label, errors, 1, 4096);
  if (stops) {
    for (let i = 0; i < stops.length; i += 1) {
      const entry = safeGet(stops.list, i);
      if (!entry.ok) {
        errors.push(`${stops.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateGradientStop(entry.value, `${stops.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateShadowLayer(layer, label, errors) {
  if (!isPlainRecord(layer)) {
    errors.push(`${label} must be a plain shadow layer object, got ${describeValue(layer)}`);
    return;
  }
  checkUnknownFields(layer, ['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset'], label, errors);
  validateFinite(layer, 'offsetX', label, errors);
  validateFinite(layer, 'offsetY', label, errors);
  validateFinite(layer, 'blur', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative for shadow blur`);
  });
  validateFinite(layer, 'spread', label, errors);
  validateColor(layer, 'color', label, errors);
  validateBool(layer, 'inset', label, errors);
}

function validateShadowsRow(row, label, errors) {
  validateEnum(row, 'target', label, errors, SIDE_V2_SHADOW_TARGET);
  const layers = readChildArray(row, 'layers', label, errors, 1, 4096);
  if (layers) {
    for (let i = 0; i < layers.length; i += 1) {
      const entry = safeGet(layers.list, i);
      if (!entry.ok) {
        errors.push(`${layers.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateShadowLayer(entry.value, `${layers.fieldLabel}[${i}]`, errors);
    }
  }
  // Phase B completeness: combined rows carry boxLayers + textLayers
  // counts splitting `layers` (box layers first); both must be >= 1 and
  // sum to layers.length. Single-target rows must not carry the counts.
  const targetRes = safeGet(row, 'target');
  const target = targetRes.ok && Number.isInteger(targetRes.value) ? targetRes.value : null;
  const boxRes = safeGet(row, 'boxLayers');
  const textRes = safeGet(row, 'textLayers');
  if (target === SIDE_V2_SHADOW_TARGET.combined) {
    const countsOk = boxRes.ok && textRes.ok
      && Number.isInteger(boxRes.value) && boxRes.value >= 1
      && Number.isInteger(textRes.value) && textRes.value >= 1;
    if (!countsOk) {
      errors.push(`${label}.boxLayers/textLayers must be integers >= 1 for combined shadow rows`);
    } else if (layers && boxRes.value + textRes.value !== layers.length) {
      errors.push(`${label}.boxLayers + textLayers must equal layers.length for combined shadow rows`);
    }
  } else if (target !== null) {
    if (boxRes.ok && boxRes.value !== undefined && boxRes.value !== 0) {
      errors.push(`${label}.boxLayers must be 0 unless target is combined`);
    }
    if (textRes.ok && textRes.value !== undefined && textRes.value !== 0) {
      errors.push(`${label}.textLayers must be 0 unless target is combined`);
    }
  }
}

function validateTransformsRow(row, label, errors) {
  const matrixRes = readField(row, 'matrix', label, errors);
  if (matrixRes.ok) {
    const matrixLabel = `${label}.matrix`;
    if (!safeIsArray(matrixRes.value)) {
      errors.push(`${matrixLabel} must be a 6-number array, got ${describeValue(matrixRes.value)}`);
    } else {
      const length = safeArrayLength(matrixRes.value);
      if (length !== 6) {
        errors.push(`${matrixLabel} must contain exactly 6 numbers, got length ${length}`);
      } else {
        for (let i = 0; i < 6; i += 1) {
          const entry = safeGet(matrixRes.value, i);
          if (!entry.ok) errors.push(`${matrixLabel}[${i}] could not be read`);
          else if (!isFiniteNumber(entry.value)) {
            errors.push(`${matrixLabel}[${i}] must be a finite number, got ${describeValue(entry.value)}`);
          }
        }
      }
    }
  }
  validateLength(row, 'originX', label, errors);
  validateLength(row, 'originY', label, errors);
  validateLength(row, 'originZ', label, errors);
  validateFinite(row, 'translatePercentX', label, errors);
  validateFinite(row, 'translatePercentY', label, errors);
  // Phase B completeness: cross-axis percentage translation coefficients
  // (pctH components); optional here for pre-v2 rows, codec fills 0.
  for (const field of ['translatePercentCrossX', 'translatePercentCrossY']) {
    const res = safeGet(row, field);
    if (res.ok && res.value !== undefined && !isFiniteNumber(res.value)) {
      errors.push(`${label}.${field} must be a finite number, got ${describeValue(res.value)}`);
    }
  }
  validateLength(row, 'perspective', label, errors);
}

function validateClipShapesRow(row, label, errors) {
  validateEnum(row, 'kind', label, errors, SIDE_V2_CLIP_KIND);
  validateEnum(row, 'fillRule', label, errors, SIDE_V2_FILL_RULE);
  const kindRes = safeGet(row, 'kind');
  const kind = kindRes.ok ? kindRes.value : null;

  const points = readChildArray(row, 'points', label, errors, 0, 4096);
  if (points) {
    for (let i = 0; i < points.length; i += 1) {
      const pointLabel = `${points.fieldLabel}[${i}]`;
      const entry = safeGet(points.list, i);
      if (!entry.ok) {
        errors.push(`${pointLabel} could not be read`);
        continue;
      }
      const point = entry.value;
      if (!isPlainRecord(point)) {
        errors.push(`${pointLabel} must be a plain { x, y } point, got ${describeValue(point)}`);
        continue;
      }
      checkUnknownFields(point, LENGTH_PAIR_FIELDS, pointLabel, errors);
      for (const axis of LENGTH_PAIR_FIELDS) {
        const axisRes = readField(point, axis, pointLabel, errors);
        if (axisRes.ok) validateLengthValue(axisRes.value, `${pointLabel}.${axis}`, errors, 'length');
      }
    }
    if (kind === SIDE_V2_CLIP_KIND.polygon && points.length < 3) {
      errors.push(`${points.fieldLabel} must contain at least 3 points for polygon, got ${points.length}`);
    }
    if (kind !== null && kind !== SIDE_V2_CLIP_KIND.polygon && points.length > 0) {
      errors.push(`${points.fieldLabel} must be empty unless kind is polygon`);
    }
  }

  for (const field of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) {
    validateLength(row, field, label, errors);
  }

  for (const field of ['roundHorizontal', 'roundVertical']) {
    const fieldLabel = `${label}.${field}`;
    const res = readField(row, field, label, errors);
    if (!res.ok) continue;
    if (!safeIsArray(res.value)) {
      errors.push(`${fieldLabel} must be an array of 0 or 4 radii, got ${describeValue(res.value)}`);
      continue;
    }
    const length = safeArrayLength(res.value);
    if (length !== 0 && length !== 4) {
      errors.push(`${fieldLabel} must contain 0 or exactly 4 radii, got ${length}`);
      continue;
    }
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(res.value, i);
      if (!entry.ok) {
        errors.push(`${fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateLengthValue(entry.value, `${fieldLabel}[${i}]`, errors, 'length');
      const len = entry.value;
      if (isPlainRecord(len)) {
        const v = safeGet(len, 'value');
        const u = safeGet(len, 'unit');
        if (v.ok && isFiniteNumber(v.value) && v.value < 0 && !(u.ok && u.value === SIDE_V2_UNIT.linear)) {
          errors.push(`${fieldLabel}[${i}].value must be non-negative for clip radii`);
        }
      }
    }
  }

  validateRadius(row, 'radius', label, errors);
  validateRadius(row, 'radiusX', label, errors);
  validateRadius(row, 'radiusY', label, errors);
  validateAxis(row, 'positionX', label, errors);
  validateAxis(row, 'positionY', label, errors);
  validateFinite(row, 'refBoxX', label, errors);
  validateFinite(row, 'refBoxY', label, errors);
  validateFinite(row, 'refBoxW', label, errors, (v, fieldLabel, errs) => {
    if (!(v > 0)) errs.push(`${fieldLabel} must be > 0 for the clip reference box`);
  });
  validateFinite(row, 'refBoxH', label, errors, (v, fieldLabel, errs) => {
    if (!(v > 0)) errs.push(`${fieldLabel} must be > 0 for the clip reference box`);
  });
}

const FILTER_VALUE_KINDS = new Set([
  SIDE_V2_FILTER_KIND.blur,
  SIDE_V2_FILTER_KIND.brightness,
  SIDE_V2_FILTER_KIND.contrast,
  SIDE_V2_FILTER_KIND.grayscale,
  SIDE_V2_FILTER_KIND.invert,
  SIDE_V2_FILTER_KIND.opacity,
  SIDE_V2_FILTER_KIND.saturate,
  SIDE_V2_FILTER_KIND.sepia,
  SIDE_V2_FILTER_KIND.hueRotate,
]);
const FILTER_CLAMPED_KINDS = new Set([
  SIDE_V2_FILTER_KIND.grayscale,
  SIDE_V2_FILTER_KIND.invert,
  SIDE_V2_FILTER_KIND.opacity,
  SIDE_V2_FILTER_KIND.sepia,
]);

function validateFilterStep(step, label, errors) {
  if (!isPlainRecord(step)) {
    errors.push(`${label} must be a plain filter step object, got ${describeValue(step)}`);
    return;
  }
  checkUnknownFields(
    step,
    ['kind', 'value', 'resourceId', 'shadowRef', 'offsetX', 'offsetY', 'blur', 'color'],
    label,
    errors,
  );
  validateEnum(step, 'kind', label, errors, SIDE_V2_FILTER_KIND);
  validateFinite(step, 'value', label, errors);
  validateU32(step, 'resourceId', label, errors);
  validateU32(step, 'shadowRef', label, errors);
  validateFinite(step, 'offsetX', label, errors);
  validateFinite(step, 'offsetY', label, errors);
  validateFinite(step, 'blur', label, errors);
  validateColor(step, 'color', label, errors);

  const kindRes = safeGet(step, 'kind');
  const valueRes = safeGet(step, 'value');
  const resourceRes = safeGet(step, 'resourceId');
  const shadowRes = safeGet(step, 'shadowRef');
  const blurRes = safeGet(step, 'blur');
  if (!kindRes.ok || !Number.isInteger(kindRes.value)) return;
  const kind = kindRes.value;

  if (FILTER_VALUE_KINDS.has(kind)) {
    if (resourceRes.ok && resourceRes.value !== 0) {
      errors.push(`${label}.resourceId must be 0 unless kind is url`);
    }
    if (shadowRes.ok && shadowRes.value !== 0) {
      errors.push(`${label}.shadowRef must be 0 unless kind is drop-shadow`);
    }
    if (valueRes.ok && isFiniteNumber(valueRes.value)) {
      if (kind === SIDE_V2_FILTER_KIND.blur && valueRes.value < 0) {
        errors.push(`${label}.value must be non-negative for blur steps`);
      }
      if (kind !== SIDE_V2_FILTER_KIND.hueRotate && valueRes.value < 0) {
        errors.push(`${label}.value must be non-negative for adjust steps`);
      }
      if (FILTER_CLAMPED_KINDS.has(kind) && valueRes.value > 1) {
        errors.push(`${label}.value must be clamped to [0, 1] for this filter kind`);
      }
    }
  } else if (kind === SIDE_V2_FILTER_KIND.url) {
    if (resourceRes.ok && isU32Code(resourceRes.value) && resourceRes.value === 0) {
      errors.push(`${label}.resourceId must be a nonzero interned id for url steps`);
    }
    if (shadowRes.ok && shadowRes.value !== 0) {
      errors.push(`${label}.shadowRef must be 0 unless kind is drop-shadow`);
    }
  } else if (kind === SIDE_V2_FILTER_KIND.dropShadow) {
    if (resourceRes.ok && resourceRes.value !== 0) {
      errors.push(`${label}.resourceId must be 0 unless kind is url`);
    }
    if (blurRes.ok && isFiniteNumber(blurRes.value) && blurRes.value < 0) {
      errors.push(`${label}.blur must be non-negative for drop-shadow steps`);
    }
  }
}

function validateFilterRow(row, label, errors) {
  const steps = readChildArray(row, 'steps', label, errors, 1, 4096);
  if (steps) {
    for (let i = 0; i < steps.length; i += 1) {
      const entry = safeGet(steps.list, i);
      if (!entry.ok) {
        errors.push(`${steps.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateFilterStep(entry.value, `${steps.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateBackgroundLayer(layer, label, errors) {
  if (!isPlainRecord(layer)) {
    errors.push(`${label} must be a plain background layer object, got ${describeValue(layer)}`);
    return;
  }
  checkUnknownFields(
    layer,
    ['kind', 'color', 'gradientRef', 'imageRef', 'sizeKind', 'sizeX', 'sizeY', 'positionX', 'positionY', 'repeatX', 'repeatY', 'clip', 'origin', 'attachment'],
    label,
    errors,
  );
  validateEnum(layer, 'kind', label, errors, SIDE_V2_BG_LAYER_KIND);
  validateColor(layer, 'color', label, errors);
  validateU32(layer, 'gradientRef', label, errors);
  validateU32(layer, 'imageRef', label, errors);
  validateEnum(layer, 'sizeKind', label, errors, SIDE_V2_BG_SIZE_KIND);
  validateLength(layer, 'sizeX', label, errors);
  validateLength(layer, 'sizeY', label, errors);
  validateAxis(layer, 'positionX', label, errors);
  validateAxis(layer, 'positionY', label, errors);
  validateEnum(layer, 'repeatX', label, errors, SIDE_V2_BG_REPEAT);
  validateEnum(layer, 'repeatY', label, errors, SIDE_V2_BG_REPEAT);
  validateEnum(layer, 'clip', label, errors, SIDE_V2_BG_CLIP);
  validateEnum(layer, 'origin', label, errors, SIDE_V2_BG_ORIGIN);
  validateEnum(layer, 'attachment', label, errors, SIDE_V2_BG_ATTACHMENT);

  const kindRes = safeGet(layer, 'kind');
  const gradRes = safeGet(layer, 'gradientRef');
  const imageRes = safeGet(layer, 'imageRef');
  if (kindRes.ok && Number.isInteger(kindRes.value)) {
    if (kindRes.value === SIDE_V2_BG_LAYER_KIND.gradient) {
      if (gradRes.ok && isU32Code(gradRes.value) && gradRes.value === 0) {
        errors.push(`${label}.gradientRef must be a nonzero gradients-table id for gradient layers`);
      }
      if (imageRes.ok && imageRes.value !== 0) {
        errors.push(`${label}.imageRef must be 0 for gradient layers`);
      }
    } else if (kindRes.value === SIDE_V2_BG_LAYER_KIND.image) {
      if (imageRes.ok && isU32Code(imageRes.value) && imageRes.value === 0) {
        errors.push(`${label}.imageRef must be a nonzero images-table id for image layers`);
      }
      if (gradRes.ok && gradRes.value !== 0) {
        errors.push(`${label}.gradientRef must be 0 for image layers`);
      }
    } else {
      if (gradRes.ok && gradRes.value !== 0) {
        errors.push(`${label}.gradientRef must be 0 unless kind is gradient`);
      }
      if (imageRes.ok && imageRes.value !== 0) {
        errors.push(`${label}.imageRef must be 0 unless kind is image`);
      }
    }
  }
  const sizeRes = safeGet(layer, 'sizeKind');
  if (sizeRes.ok && sizeRes.value === SIDE_V2_BG_SIZE_KIND.cover
    || sizeRes.ok && sizeRes.value === SIDE_V2_BG_SIZE_KIND.contain) {
    for (const field of ['sizeX', 'sizeY']) {
      const len = readField(layer, field, label, errors);
      if (len.ok && isPlainRecord(len.value)) {
        const unit = safeGet(len.value, 'unit');
        const val = safeGet(len.value, 'value');
        if (unit.ok && val.ok && (unit.value !== 0 || val.value !== 0)) {
          errors.push(`${label}.${field} must be unset when sizeKind is cover/contain`);
        }
      }
    }
  }
}

function validateBackgroundLayersRow(row, label, errors) {
  const layers = readChildArray(row, 'layers', label, errors, 1, 4096);
  if (layers) {
    for (let i = 0; i < layers.length; i += 1) {
      const entry = safeGet(layers.list, i);
      if (!entry.ok) {
        errors.push(`${layers.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateBackgroundLayer(entry.value, `${layers.fieldLabel}[${i}]`, errors);
    }
  }
}

// Grid track nodes nest via min/max/fitValue/tracks; ancestors + depth guard.

function validateTrackNode(track, label, errors, depth, ancestors) {
  if (depth > SIDE_TABLES_V2_MAX_TRACK_DEPTH) {
    errors.push(`${label} exceeds maximum track nesting depth ${SIDE_TABLES_V2_MAX_TRACK_DEPTH}`);
    return;
  }
  if (!isPlainRecord(track)) {
    errors.push(`${label} must be a plain track node object, got ${describeValue(track)}`);
    return;
  }
  if (ancestors.has(track)) {
    errors.push(`${label} is a cyclic track reference`);
    return;
  }
  ancestors.add(track);
  try {
    checkUnknownFields(
      track,
      ['kind', 'unit', 'value', 'pxTerm', 'countKind', 'count', 'min', 'max', 'fitValue', 'tracks', 'nameIds'],
      label,
      errors,
    );
    validateEnum(track, 'kind', label, errors, SIDE_V2_GRID_TRACK_KIND);
    validateEnum(track, 'countKind', label, errors, SIDE_V2_GRID_REPEAT_KIND);

    const unitRes = readField(track, 'unit', label, errors);
    if (unitRes.ok && !isEnumCode(unitRes.value, SIDE_V2_UNIT) && unitRes.value !== 0) {
      errors.push(`${label}.unit must be a known length unit code or 0, got ${describeValue(unitRes.value)}`);
    }
    validateFinite(track, 'value', label, errors);
    {
      const pxRes = safeGet(track, 'pxTerm');
      if (pxRes.ok && pxRes.value !== undefined) {
        if (!isFiniteNumber(pxRes.value)) {
          errors.push(`${label}.pxTerm must be a finite number, got ${describeValue(pxRes.value)}`);
        } else if (!(unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear) && pxRes.value !== 0) {
          errors.push(`${label}.pxTerm must be 0 unless unit is linear (8)`);
        }
      }
      if (unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear && (!pxRes.ok || pxRes.value === undefined)) {
        errors.push(`${label}.pxTerm must be present for linear length tracks`);
      }
    }
    validateU32(track, 'count', label, errors);

    const kindRes = safeGet(track, 'kind');
    const kind = kindRes.ok && Number.isInteger(kindRes.value) ? kindRes.value : null;
    const valueRes = safeGet(track, 'value');
    const countRes = safeGet(track, 'count');
    const countKindRes = safeGet(track, 'countKind');

    const isSimple = kind === SIDE_V2_GRID_TRACK_KIND.auto
      || kind === SIDE_V2_GRID_TRACK_KIND.minContent
      || kind === SIDE_V2_GRID_TRACK_KIND.maxContent;
    const isLength = kind === SIDE_V2_GRID_TRACK_KIND.length;
    const isFr = kind === SIDE_V2_GRID_TRACK_KIND.fr;
    const isMinmax = kind === SIDE_V2_GRID_TRACK_KIND.minmax;
    const isFit = kind === SIDE_V2_GRID_TRACK_KIND.fitContent;
    const isRepeat = kind === SIDE_V2_GRID_TRACK_KIND.repeat;
    const isLineNames = kind === SIDE_V2_GRID_TRACK_KIND.lineNames;

    if (kind !== null) {
      if (isLength) {
        if (unitRes.ok && unitRes.value === 0) {
          errors.push(`${label}.unit must be a nonzero length unit code for length tracks`);
        }
        if (valueRes.ok && isFiniteNumber(valueRes.value) && valueRes.value < 0
          && !(unitRes.ok && unitRes.value === SIDE_V2_UNIT.linear)) {
          errors.push(`${label}.value must be non-negative for length tracks`);
        }
      } else if (isFr) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for fr tracks`);
        }
        if (valueRes.ok && isFiniteNumber(valueRes.value) && valueRes.value < 0) {
          errors.push(`${label}.value must be non-negative for fr tracks`);
        }
      } else if (isSimple || isLineNames) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for this track kind`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for this track kind`);
        }
      } else if (isMinmax || isFit) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for this track kind`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for this track kind`);
        }
      } else if (isRepeat) {
        if (unitRes.ok && unitRes.value !== 0) {
          errors.push(`${label}.unit must be 0 for repeat tracks`);
        }
        if (valueRes.ok && valueRes.value !== 0) {
          errors.push(`${label}.value must be 0 for repeat tracks`);
        }
        if (countKindRes.ok && countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.integer) {
          if (countRes.ok && !(isU32Code(countRes.value) && countRes.value >= 1)) {
            errors.push(`${label}.count must be an integer >= 1 for integer repeats`);
          }
        } else if (countKindRes.ok
          && (countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.autoFill
            || countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.autoFit)) {
          if (countRes.ok && countRes.value !== 0) {
            errors.push(`${label}.count must be 0 for auto-fill/auto-fit repeats`);
          }
        } else if (countKindRes.ok && countKindRes.value === SIDE_V2_GRID_REPEAT_KIND.unset) {
          errors.push(`${label}.countKind must name the repeat form for repeat tracks`);
        }
      }
      if (!isRepeat && countKindRes.ok && countKindRes.value !== 0) {
        errors.push(`${label}.countKind must be 0 unless kind is repeat`);
      }
      if (!isRepeat && countRes.ok && countRes.value !== 0) {
        errors.push(`${label}.count must be 0 unless kind is repeat`);
      }
    }

    const nullableNodes = ['min', 'max', 'fitValue'];
    for (const field of nullableNodes) {
      const res = readField(track, field, label, errors);
      if (!res.ok) continue;
      const expected = (field === 'fitValue' && isFit) || (isMinmax && (field === 'min' || field === 'max'));
      if (res.value === null) {
        if (expected) errors.push(`${label}.${field} must be a track node for this kind`);
        continue;
      }
      if (!expected) {
        errors.push(`${label}.${field} must be null for this track kind`);
        continue;
      }
      validateTrackNode(res.value, `${label}.${field}`, errors, depth + 1, ancestors);
      if (field === 'fitValue' && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (!childKind.ok || childKind.value !== SIDE_V2_GRID_TRACK_KIND.length) {
          errors.push(`${label}.fitValue must be a length track`);
        }
      }
      if (field === 'min' && isMinmax && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (childKind.ok && childKind.value === SIDE_V2_GRID_TRACK_KIND.fr) {
          errors.push(`${label}.min must not be an fr track`);
        }
        if (childKind.ok && (childKind.value === SIDE_V2_GRID_TRACK_KIND.minmax
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.fitContent
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.repeat
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.lineNames)) {
          errors.push(`${label}.min must not be a ${describeValue(childKind.value)} track`);
        }
      }
      if (field === 'max' && isMinmax && isPlainRecord(res.value)) {
        const childKind = safeGet(res.value, 'kind');
        if (childKind.ok && (childKind.value === SIDE_V2_GRID_TRACK_KIND.minmax
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.fitContent
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.repeat
          || childKind.value === SIDE_V2_GRID_TRACK_KIND.lineNames)) {
          errors.push(`${label}.max must not be a ${describeValue(childKind.value)} track`);
        }
      }
    }

    const tracksRes = readField(track, 'tracks', label, errors);
    if (tracksRes.ok) {
      const tracksLabel = `${label}.tracks`;
      if (!safeIsArray(tracksRes.value)) {
        errors.push(`${tracksLabel} must be an array, got ${describeValue(tracksRes.value)}`);
      } else {
        const length = safeArrayLength(tracksRes.value);
        if (length < 0) {
          errors.push(`${tracksLabel} length could not be read`);
        } else if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
          errors.push(`${tracksLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
        } else if (isRepeat && length === 0) {
          errors.push(`${tracksLabel} must be non-empty for repeat tracks`);
        } else if (!isRepeat && length > 0) {
          errors.push(`${tracksLabel} must be empty unless kind is repeat`);
        } else {
          for (let i = 0; i < length; i += 1) {
            const entry = safeGet(tracksRes.value, i);
            if (!entry.ok) {
              errors.push(`${tracksLabel}[${i}] could not be read`);
              continue;
            }
            validateTrackNode(entry.value, `${tracksLabel}[${i}]`, errors, depth + 1, ancestors);
          }
        }
      }
    }

    const namesRes = readField(track, 'nameIds', label, errors);
    if (namesRes.ok) {
      const namesLabel = `${label}.nameIds`;
      if (!safeIsArray(namesRes.value)) {
        errors.push(`${namesLabel} must be an array of u32 interned ids, got ${describeValue(namesRes.value)}`);
      } else {
        const length = safeArrayLength(namesRes.value);
        if (length < 0) {
          errors.push(`${namesLabel} length could not be read`);
        } else if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
          errors.push(`${namesLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
        } else if (isLineNames && length === 0) {
          errors.push(`${namesLabel} must be non-empty for line-names tracks`);
        } else if (!isLineNames && length > 0) {
          errors.push(`${namesLabel} must be empty unless kind is line-names`);
        } else {
          for (let i = 0; i < length; i += 1) {
            const entry = safeGet(namesRes.value, i);
            if (!entry.ok) errors.push(`${namesLabel}[${i}] could not be read`);
            else if (!isU32Code(entry.value)) {
              errors.push(`${namesLabel}[${i}] must be a u32 integer, got ${describeValue(entry.value)}`);
            }
          }
        }
      }
    }
  } finally {
    ancestors.delete(track);
  }
}

const GRID_LINE_FIELDS = Object.freeze(['kind', 'value', 'name']);

function validateGridLineValue(value, label, errors) {
  if (!isPlainRecord(value)) {
    errors.push(`${label} must be a plain { kind, value, name } grid line, got ${describeValue(value)}`);
    return false;
  }
  checkUnknownFields(value, GRID_LINE_FIELDS, label, errors);
  const kindRes = readField(value, 'kind', label, errors);
  const valueRes = readField(value, 'value', label, errors);
  const nameRes = readField(value, 'name', label, errors);
  let kind = null;
  let lineValue = 0;
  let lineName = 0;
  if (kindRes.ok) {
    if (!Number.isInteger(kindRes.value) || kindRes.value < SIDE_V2_GRID_LINE_KIND.auto
      || kindRes.value > SIDE_V2_GRID_LINE_KIND.spanNamed) {
      errors.push(`${label}.kind must be 0 (auto), 1 (integer), 2 (span), 3 (named) or 4 (span named), got ${describeValue(kindRes.value)}`);
    } else {
      kind = kindRes.value;
    }
  }
  if (valueRes.ok) {
    if (!isU32Code(valueRes.value)) {
      errors.push(`${label}.value must be a u32 integer, got ${describeValue(valueRes.value)}`);
    } else {
      lineValue = valueRes.value;
    }
  }
  if (nameRes.ok) {
    if (!isU32Code(nameRes.value)) {
      errors.push(`${label}.name must be a u32 integer, got ${describeValue(nameRes.value)}`);
    } else {
      lineName = nameRes.value;
    }
  }
  if (kind === null) return lineValue !== 0 || lineName !== 0;
  if (kind === SIDE_V2_GRID_LINE_KIND.auto) {
    if (lineValue !== 0 || lineName !== 0) {
      errors.push(`${label} auto grid line must carry value 0 and name 0`);
    }
  } else if (kind === SIDE_V2_GRID_LINE_KIND.integer) {
    if (lineName !== 0) errors.push(`${label}.name must be 0 for integer grid lines`);
  } else if (kind === SIDE_V2_GRID_LINE_KIND.span) {
    if (lineName !== 0) errors.push(`${label}.name must be 0 for span grid lines`);
    if ((lineValue | 0) < 1) errors.push(`${label}.value must be a positive i32 span count`);
  } else if (kind === SIDE_V2_GRID_LINE_KIND.named) {
    if (lineName === 0) errors.push(`${label}.name must be a nonzero grid line name id for named grid lines`);
  } else {
    if (lineName === 0) errors.push(`${label}.name must be a nonzero grid line name id for span named grid lines`);
    if ((lineValue | 0) < 1) errors.push(`${label}.value must be a positive i32 span count`);
  }
  return kind !== SIDE_V2_GRID_LINE_KIND.auto || lineValue !== 0 || lineName !== 0;
}

function validateGridTracksRow(row, label, errors) {
  validateEnum(row, 'axis', label, errors, SIDE_V2_GRID_AXIS);
  const axisRes = safeGet(row, 'axis');
  const axis = axisRes.ok && Number.isInteger(axisRes.value) ? axisRes.value : null;
  const ancestors = new Set();
  const validateTrackList = (field) => {
    const tracks = readChildArray(row, field, label, errors, 1, 4096);
    if (tracks) {
      for (let i = 0; i < tracks.length; i += 1) {
        const entry = safeGet(tracks.list, i);
        if (!entry.ok) {
          errors.push(`${tracks.fieldLabel}[${i}] could not be read`);
          continue;
        }
        validateTrackNode(entry.value, `${tracks.fieldLabel}[${i}]`, errors, 1, ancestors);
      }
    }
    return tracks;
  };
  if (axis === SIDE_V2_GRID_AXIS.both) {
    // Phase B completeness: both-axis rows carry columnTracks + rowTracks;
    // `tracks` must mirror the columns list length for legacy readers.
    const cols = validateTrackList('columnTracks');
    validateTrackList('rowTracks');
    const tracksRes = safeGet(row, 'tracks');
    if (cols && tracksRes.ok && safeIsArray(tracksRes.value) && safeArrayLength(tracksRes.value) !== cols.length) {
      errors.push(`${label}.tracks length must equal columnTracks length for both-axis rows`);
    }
  } else {
    validateTrackList('tracks');
    for (const field of ['columnTracks', 'rowTracks']) {
      const res = safeGet(row, field);
      if (res.ok && res.value !== undefined && !(safeIsArray(res.value) && safeArrayLength(res.value) === 0)) {
        errors.push(`${label}.${field} must be absent or empty unless axis is both`);
      }
    }
  }

  // UST1 gridTracks extension fields (optional; absent = CSS-initial defaults).
  let autoFlow = 0;
  const autoFlowRes = safeGet(row, 'autoFlow');
  if (!autoFlowRes.ok) {
    errors.push(`${label}.autoFlow could not be read`);
  } else if (autoFlowRes.value !== undefined) {
    if (!isU32Code(autoFlowRes.value)) {
      errors.push(`${label}.autoFlow must be a u32 integer, got ${describeValue(autoFlowRes.value)}`);
    } else if ((autoFlowRes.value & ~SIDE_V2_GRID_AUTO_FLOW.known) !== 0) {
      errors.push(`${label}.autoFlow has unknown bits 0x${(autoFlowRes.value >>> 0).toString(16)}`);
    } else if ((autoFlowRes.value & SIDE_V2_GRID_AUTO_FLOW.row) !== 0
      && (autoFlowRes.value & SIDE_V2_GRID_AUTO_FLOW.column) !== 0) {
      errors.push(`${label}.autoFlow must not set row and column bits together`);
    } else {
      autoFlow = autoFlowRes.value;
    }
  }

  let hasLinePayload = false;
  for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
    const res = safeGet(row, field);
    if (!res.ok) {
      errors.push(`${label}.${field} could not be read`);
      continue;
    }
    if (res.value === undefined) continue;
    if (validateGridLineValue(res.value, `${label}.${field}`, errors)) hasLinePayload = true;
  }

  let flags = 0;
  const flagsRes = safeGet(row, 'flags');
  if (!flagsRes.ok) {
    errors.push(`${label}.flags could not be read`);
  } else if (flagsRes.value !== undefined) {
    if (!isU32Code(flagsRes.value)) {
      errors.push(`${label}.flags must be a u32 integer, got ${describeValue(flagsRes.value)}`);
    } else if ((flagsRes.value & ~SIDE_V2_GRID_FLAG.known) !== 0) {
      errors.push(`${label}.flags has unknown bits 0x${(flagsRes.value >>> 0).toString(16)}`);
    } else {
      flags = flagsRes.value;
    }
  }

  const validateAutoTracks = (field) => {
    const res = safeGet(row, field);
    if (!res.ok) {
      errors.push(`${label}.${field} could not be read`);
      return 0;
    }
    if (res.value === undefined) return 0;
    const fieldLabel = `${label}.${field}`;
    if (!safeIsArray(res.value)) {
      errors.push(`${fieldLabel} must be an array, got ${describeValue(res.value)}`);
      return 0;
    }
    const length = safeArrayLength(res.value);
    if (length < 0) {
      errors.push(`${fieldLabel} length could not be read`);
      return 0;
    }
    if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
      errors.push(`${fieldLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
      return 0;
    }
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(res.value, i);
      if (!entry.ok) {
        errors.push(`${fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateTrackNode(entry.value, `${fieldLabel}[${i}]`, errors, 1, ancestors);
    }
    return length;
  };
  const autoColumnsLength = validateAutoTracks('autoColumns');
  const autoRowsLength = validateAutoTracks('autoRows');

  const hasPayload = autoFlow !== 0 || hasLinePayload || autoColumnsLength > 0 || autoRowsLength > 0;
  if (hasPayload && (flags & SIDE_V2_GRID_FLAG.explicit) === 0) {
    errors.push(`${label}.flags must set the explicit bit when extension payload is present`);
  }
}

function validateEasingStops(entry, label, errors) {
  const stopsRes = safeGet(entry, 'easingStops');
  const kindRes = safeGet(entry, 'easingKind');
  if (!stopsRes.ok) {
    errors.push(`${label}.easingStops could not be read`);
    return;
  }
  const kind = kindRes.ok ? kindRes.value : null;
  const stopsLabel = `${label}.easingStops`;
  if (!safeIsArray(stopsRes.value)) {
    errors.push(`${stopsLabel} must be an array, got ${describeValue(stopsRes.value)}`);
    return;
  }
  const length = safeArrayLength(stopsRes.value);
  if (length < 0) {
    errors.push(`${stopsLabel} length could not be read`);
    return;
  }
  if (length > SIDE_TABLES_V2_MAX_CHILDREN) {
    errors.push(`${stopsLabel} has ${length} entries, exceeding the supported limit ${SIDE_TABLES_V2_MAX_CHILDREN}`);
    return;
  }
  if (kind === SIDE_V2_EASING_KIND.linearStops) {
    if (length < 4 || length % 2 !== 0) {
      errors.push(`${stopsLabel} must hold at least 2 offset/value pairs for linearStops easing`);
      return;
    }
  } else if (length > 0) {
    errors.push(`${stopsLabel} must be empty unless easingKind is linearStops`);
    return;
  }
  let previous = null;
  for (let i = 0; i < length; i += 1) {
    const ch = safeGet(stopsRes.value, i);
    if (!ch.ok) {
      errors.push(`${stopsLabel}[${i}] could not be read`);
      continue;
    }
    if (!isFiniteNumber(ch.value)) {
      errors.push(`${stopsLabel}[${i}] must be a finite number, got ${describeValue(ch.value)}`);
      continue;
    }
    if (i % 2 === 0) {
      if (ch.value < 0 || ch.value > 1) {
        errors.push(`${stopsLabel}[${i}] offset must be in [0, 1]`);
      }
      if (previous !== null && ch.value < previous) {
        errors.push(`${stopsLabel} offsets must be non-decreasing`);
      }
      previous = ch.value;
    }
  }
}

function validateAnimationEntry(entry, label, errors) {
  if (!isPlainRecord(entry)) {
    errors.push(`${label} must be a plain animation entry object, got ${describeValue(entry)}`);
    return;
  }
  checkUnknownFields(
    entry,
    ['entryKind', 'keyframesRef', 'propertyId', 'duration', 'delay', 'easingKind', 'easingKeyword', 'bezierX1', 'bezierY1', 'bezierX2', 'bezierY2', 'stepsCount', 'stepsPosition', 'iterationKind', 'iterationCount', 'direction', 'fillMode', 'playState', 'easingStops'],
    label,
    errors,
  );
  validateEnum(entry, 'entryKind', label, errors, SIDE_V2_ANIMATION_ENTRY_KIND);
  validateU32(entry, 'keyframesRef', label, errors);
  validateU32(entry, 'propertyId', label, errors);
  validateFinite(entry, 'duration', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative (seconds)`);
  });
  validateFinite(entry, 'delay', label, errors);
  validateEnum(entry, 'easingKind', label, errors, SIDE_V2_EASING_KIND);
  validateEnum(entry, 'easingKeyword', label, errors, SIDE_V2_EASING_KEYWORD);
  validateFinite(entry, 'bezierX1', label, errors);
  validateFinite(entry, 'bezierY1', label, errors);
  validateFinite(entry, 'bezierX2', label, errors);
  validateFinite(entry, 'bezierY2', label, errors);
  validateU32(entry, 'stepsCount', label, errors);
  validateEnum(entry, 'stepsPosition', label, errors, SIDE_V2_STEPS_POSITION);
  validateEnum(entry, 'iterationKind', label, errors, SIDE_V2_ITERATION_KIND);
  validateFinite(entry, 'iterationCount', label, errors);
  validateEnum(entry, 'direction', label, errors, SIDE_V2_ANIMATION_DIRECTION);
  validateEnum(entry, 'fillMode', label, errors, SIDE_V2_FILL_MODE);
  validateEnum(entry, 'playState', label, errors, SIDE_V2_PLAY_STATE);
  validateEasingStops(entry, label, errors);

  const entryKindRes = safeGet(entry, 'entryKind');
  const easingKindRes = safeGet(entry, 'easingKind');
  const keywordRes = safeGet(entry, 'easingKeyword');
  const keyframesRes = safeGet(entry, 'keyframesRef');
  const propertyRes = safeGet(entry, 'propertyId');
  const iterationKindRes = safeGet(entry, 'iterationKind');
  const iterationCountRes = safeGet(entry, 'iterationCount');
  const stepsCountRes = safeGet(entry, 'stepsCount');
  const stepsPosRes = safeGet(entry, 'stepsPosition');
  const x1 = safeGet(entry, 'bezierX1');
  const x2 = safeGet(entry, 'bezierX2');

  if (entryKindRes.ok && Number.isInteger(entryKindRes.value)) {
    if (entryKindRes.value === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      // Phase B completeness: keyframesRef 0 is legal for unnamed
      // animations (`animation: 1s linear`, `animation-name: none`) —
      // the consumer treats 0 as "no keyframes name".
      if (propertyRes.ok && propertyRes.value !== 0) {
        errors.push(`${label}.propertyId must be 0 for animation entries`);
      }
    } else if (entryKindRes.value === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      if (propertyRes.ok && isU32Code(propertyRes.value) && propertyRes.value === 0) {
        errors.push(`${label}.propertyId must be a nonzero interned id for transition entries`);
      }
      if (keyframesRes.ok && keyframesRes.value !== 0) {
        errors.push(`${label}.keyframesRef must be 0 for transition entries`);
      }
      if (iterationKindRes.ok && iterationKindRes.value !== 0) {
        errors.push(`${label}.iterationKind must be 0 for transition entries`);
      }
      if (iterationCountRes.ok && iterationCountRes.value !== 0) {
        errors.push(`${label}.iterationCount must be 0 for transition entries`);
      }
      // Phase B completeness: transition steps() easing is legal; the
      // generic steps branch below (stepsCount >= 1) still applies, and
      // jump-none still requires stepsCount >= 2.
    }
  }

  if (easingKindRes.ok && Number.isInteger(easingKindRes.value)) {
    const easingKind = easingKindRes.value;
    if (easingKind === SIDE_V2_EASING_KIND.keyword) {
      if (keywordRes.ok && keywordRes.value === 0) {
        errors.push(`${label}.easingKeyword must be nonzero when easingKind is keyword`);
      }
    } else if (keywordRes.ok && keywordRes.value !== 0) {
      errors.push(`${label}.easingKeyword must be 0 unless easingKind is keyword`);
    }
    if (easingKind === SIDE_V2_EASING_KIND.cubicBezier) {
      if (x1.ok && isFiniteNumber(x1.value) && (x1.value < 0 || x1.value > 1)) {
        errors.push(`${label}.bezierX1 must be in [0, 1]`);
      }
      if (x2.ok && isFiniteNumber(x2.value) && (x2.value < 0 || x2.value > 1)) {
        errors.push(`${label}.bezierX2 must be in [0, 1]`);
      }
    } else {
      for (const field of ['bezierX1', 'bezierY1', 'bezierX2', 'bezierY2']) {
        const res = safeGet(entry, field);
        if (res.ok && res.value !== 0) {
          errors.push(`${label}.${field} must be 0 unless easingKind is cubicBezier`);
        }
      }
    }
    if (easingKind === SIDE_V2_EASING_KIND.steps) {
      if (stepsCountRes.ok && !(isU32Code(stepsCountRes.value) && stepsCountRes.value >= 1)) {
        errors.push(`${label}.stepsCount must be an integer >= 1 for steps easing`);
      }
      if (stepsPosRes.ok && stepsPosRes.value === SIDE_V2_STEPS_POSITION.jumpNone
        && stepsCountRes.ok && stepsCountRes.value < 2) {
        errors.push(`${label}.stepsCount must be >= 2 when stepsPosition is jumpNone`);
      }
    } else {
      if (stepsCountRes.ok && stepsCountRes.value !== 0) {
        errors.push(`${label}.stepsCount must be 0 unless easingKind is steps`);
      }
      if (stepsPosRes.ok && stepsPosRes.value !== 0) {
        errors.push(`${label}.stepsPosition must be 0 unless easingKind is steps`);
      }
    }
  }

  if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.finite) {
    if (iterationCountRes.ok && !(isFiniteNumber(iterationCountRes.value) && iterationCountRes.value > 0)) {
      errors.push(`${label}.iterationCount must be a positive finite number for finite iteration`);
    }
  } else if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.infinite) {
    if (iterationCountRes.ok && iterationCountRes.value !== 0) {
      errors.push(`${label}.iterationCount must be 0 when iterationKind is infinite`);
    }
  } else if (iterationKindRes.ok && iterationKindRes.value === SIDE_V2_ITERATION_KIND.unset) {
    if (iterationCountRes.ok && iterationCountRes.value !== 0) {
      errors.push(`${label}.iterationCount must be 0 when iterationKind is unset`);
    }
  }
}

function validateAnimationsRow(row, label, errors) {
  const entries = readChildArray(row, 'entries', label, errors, 1, 4096);
  if (entries) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = safeGet(entries.list, i);
      if (!entry.ok) {
        errors.push(`${entries.fieldLabel}[${i}] could not be read`);
        continue;
      }
      validateAnimationEntry(entry.value, `${entries.fieldLabel}[${i}]`, errors);
    }
  }
}

function validateTextExtrasRow(row, label, errors) {
  validateBool(row, 'hasTextStroke', label, errors);
  validateFinite(row, 'textStrokeWidth', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative (px)`);
  });
  validateColor(row, 'textStrokeColor', label, errors);
  validateBool(row, 'hasTextFillColor', label, errors);
  validateColor(row, 'textFillColor', label, errors);
  validateU32(row, 'fontVariantNumericMask', label, errors);
  validateU32(row, 'fontFamilyId', label, errors);
  validateEnum(row, 'fontStyle', label, errors, SIDE_V2_FONT_STYLE);
  validateEnum(row, 'whiteSpace', label, errors, SIDE_V2_WHITE_SPACE);
  validateEnum(row, 'wordBreak', label, errors, SIDE_V2_WORD_BREAK);
  validateEnum(row, 'overflowWrap', label, errors, SIDE_V2_OVERFLOW_WRAP);
  // Phase B completeness: flex-basis values the frozen record word cannot
  // carry (content / ch / linear calc). Optional for pre-v2 rows.
  {
    const kindRes = safeGet(row, 'flexBasisKind');
    const valueRes = safeGet(row, 'flexBasisValue');
    const pxRes = safeGet(row, 'flexBasisPxTerm');
    if (kindRes.ok && kindRes.value !== undefined) {
      if (!isEnumCode(kindRes.value, SIDE_V2_FLEX_BASIS_KIND)) {
        errors.push(`${label}.flexBasisKind must be a known flex-basis kind code, got ${describeValue(kindRes.value)}`);
      } else if (kindRes.value !== SIDE_V2_FLEX_BASIS_KIND.unset) {
        if (!valueRes.ok || valueRes.value === undefined || !isFiniteNumber(valueRes.value)) {
          errors.push(`${label}.flexBasisValue must be a finite number for flex-basis kinds`);
        }
        if (!pxRes.ok || pxRes.value === undefined || !isFiniteNumber(pxRes.value)) {
          errors.push(`${label}.flexBasisPxTerm must be a finite number for flex-basis kinds`);
        } else if (kindRes.value !== SIDE_V2_FLEX_BASIS_KIND.linear && pxRes.value !== 0) {
          errors.push(`${label}.flexBasisPxTerm must be 0 unless flexBasisKind is linear`);
        }
      }
    } else if (valueRes.ok && valueRes.value !== undefined && !isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.flexBasisValue must be a finite number, got ${describeValue(valueRes.value)}`);
    }
    if (pxRes.ok && pxRes.value !== undefined && !isFiniteNumber(pxRes.value)) {
      errors.push(`${label}.flexBasisPxTerm must be a finite number, got ${describeValue(pxRes.value)}`);
    }
  }

  {
    const bcRes = safeGet(row, 'borderColors');
    if (bcRes.ok && bcRes.value !== undefined) {
      const bc = bcRes.value;
      if (!safeIsArray(bc) || safeArrayLength(bc) !== 4) {
        errors.push(`${label}.borderColors must be an array of 4 [r, g, b, a] color arrays`);
      } else {
        for (let side = 0; side < 4; side += 1) {
          const sideRes = safeGet(bc, side);
          if (!sideRes.ok) errors.push(`${label}.borderColors[${side}] could not be read`);
          else validateColorValue(sideRes.value, `${label}.borderColors[${side}]`, errors);
        }
      }
    }
  }

  const maskRes = safeGet(row, 'fontVariantNumericMask');
  if (maskRes.ok && isU32Code(maskRes.value)) {
    const mask = maskRes.value;
    const knownMask = 0
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal
      | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero;
    if ((mask & ~knownMask) !== 0) {
      errors.push(`${label}.fontVariantNumericMask sets unknown bits`);
    }
    const has = (bit) => (mask & bit) !== 0;
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) && mask !== SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) {
      errors.push(`${label}.fontVariantNumericMask 'normal' cannot be combined with other keywords`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums)) {
      errors.push(`${label}.fontVariantNumericMask conflicting lining-nums/oldstyle-nums`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums)) {
      errors.push(`${label}.fontVariantNumericMask conflicting proportional-nums/tabular-nums`);
    }
    if (has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions) && has(SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions)) {
      errors.push(`${label}.fontVariantNumericMask conflicting diagonal-fractions/stacked-fractions`);
    }
  }
}

function validateTableStylesRow(row, label, errors) {
  validateEnum(row, 'tableLayout', label, errors, SIDE_V2_TABLE_LAYOUT);
  validateEnum(row, 'borderCollapse', label, errors, SIDE_V2_BORDER_COLLAPSE);
  validateLength(row, 'borderSpacingX', label, errors);
  validateLength(row, 'borderSpacingY', label, errors);
  validateU32(row, 'borderSpacingCount', label, errors);
  validateEnum(row, 'captionSide', label, errors, SIDE_V2_CAPTION_SIDE);
  validateEnum(row, 'emptyCells', label, errors, SIDE_V2_EMPTY_CELLS);

  const countRes = safeGet(row, 'borderSpacingCount');
  if (countRes.ok && isU32Code(countRes.value)) {
    if (countRes.value > 2) {
      errors.push(`${label}.borderSpacingCount must be 0, 1 or 2`);
    }
    for (const field of ['borderSpacingX', 'borderSpacingY']) {
      const lenRes = safeGet(row, field);
      if (!lenRes.ok || !isPlainRecord(lenRes.value)) continue;
      const unitRes = safeGet(lenRes.value, 'unit');
      const valueRes = safeGet(lenRes.value, 'value');
      if (!unitRes.ok || !valueRes.ok) continue;
      if (countRes.value === 0 && (unitRes.value !== 0 || valueRes.value !== 0)) {
        errors.push(`${label}.${field} must be unset when borderSpacingCount is 0`);
      }
      if ((countRes.value === 1 || countRes.value === 2)
        && isFiniteNumber(valueRes.value) && valueRes.value < 0
        && unitRes.value !== SIDE_V2_UNIT.linear) {
        errors.push(`${label}.${field}.value must be non-negative for border spacing`);
      }
      if (unitRes.value === SIDE_V2_UNIT.percent || unitRes.value === SIDE_V2_UNIT.linear) {
        errors.push(`${label}.${field}.unit must not be percent or linear for border spacing`);
      }
    }
    if (countRes.value === 1) {
      const yRes = safeGet(row, 'borderSpacingY');
      if (yRes.ok && isPlainRecord(yRes.value)) {
        const unitRes = safeGet(yRes.value, 'unit');
        const valueRes = safeGet(yRes.value, 'value');
        if (unitRes.ok && valueRes.ok && (unitRes.value !== 0 || valueRes.value !== 0)) {
          errors.push(`${label}.borderSpacingY must be unset when borderSpacingCount is 1`);
        }
      }
    }
  }
}

function validateImagesRow(row, label, errors) {
  validateU32(row, 'resourceId', label, errors);
  validateFinite(row, 'intrinsicWidth', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative`);
  });
  validateFinite(row, 'intrinsicHeight', label, errors, (v, fieldLabel, errs) => {
    if (v < 0) errs.push(`${fieldLabel} must be non-negative`);
  });
  validateEnum(row, 'objectFit', label, errors, SIDE_V2_OBJECT_FIT);
  validateAxis(row, 'objectPositionX', label, errors);
  validateAxis(row, 'objectPositionY', label, errors);
}

const ROW_FIELDS_BY_KIND = Object.freeze({
  gradients: Object.freeze(['kind', 'angle', 'center', 'end', 'shape', 'sizeKind', 'sizeX', 'sizeY', 'stops']),
  shadows: Object.freeze(['target', 'boxLayers', 'textLayers', 'layers']),
  transforms: Object.freeze(['matrix', 'originX', 'originY', 'originZ', 'translatePercentX', 'translatePercentY', 'translatePercentCrossX', 'translatePercentCrossY', 'perspective']),
  clipShapes: Object.freeze(['kind', 'fillRule', 'points', 'insetTop', 'insetRight', 'insetBottom', 'insetLeft', 'roundHorizontal', 'roundVertical', 'radius', 'radiusX', 'radiusY', 'positionX', 'positionY', 'refBoxX', 'refBoxY', 'refBoxW', 'refBoxH']),
  filters: Object.freeze(['steps']),
  backdropFilters: Object.freeze(['steps']),
  backgroundLayers: Object.freeze(['layers']),
  gridTracks: Object.freeze(['axis', 'tracks', 'columnTracks', 'rowTracks', 'autoFlow', 'columnStart', 'columnEnd', 'rowStart', 'rowEnd', 'flags', 'autoColumns', 'autoRows']),
  animations: Object.freeze(['entries']),
  textExtras: Object.freeze(['hasTextStroke', 'textStrokeWidth', 'textStrokeColor', 'hasTextFillColor', 'textFillColor', 'fontVariantNumericMask', 'fontFamilyId', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap', 'flexBasisKind', 'flexBasisValue', 'flexBasisPxTerm', 'borderColors']),
  tableStyles: Object.freeze(['tableLayout', 'borderCollapse', 'borderSpacingX', 'borderSpacingY', 'borderSpacingCount', 'captionSide', 'emptyCells']),
  images: Object.freeze(['resourceId', 'intrinsicWidth', 'intrinsicHeight', 'objectFit', 'objectPositionX', 'objectPositionY']),
});

const ROW_VALIDATORS = Object.freeze({
  gradients: validateGradientsRow,
  shadows: validateShadowsRow,
  transforms: validateTransformsRow,
  clipShapes: validateClipShapesRow,
  filters: validateFilterRow,
  backdropFilters: validateFilterRow,
  backgroundLayers: validateBackgroundLayersRow,
  gridTracks: validateGridTracksRow,
  animations: validateAnimationsRow,
  textExtras: validateTextExtrasRow,
  tableStyles: validateTableStylesRow,
  images: validateImagesRow,
});

function isKnownTableKind(tableKind) {
  return typeof tableKind === 'string' && OWN.call(SIDE_TABLE_INDEX, tableKind);
}

function collectSideRowErrorsInner(tableKind, row) {
  const errors = [];
  if (!isKnownTableKind(tableKind)) {
    return [`unknown side table kind ${describeValue(tableKind)}`];
  }
  const label = `${tableKind} row`;
  if (!isPlainRecord(row)) {
    return [`${label} must be a plain object, got ${describeValue(row)}`];
  }
  checkUnknownFields(row, ROW_FIELDS_BY_KIND[tableKind], label, errors);
  ROW_VALIDATORS[tableKind](row, label, errors);
  return errors;
}

/**
 * Collect structured validation errors for one typed side-table row.
 * Returns an array of human-readable error strings for invalid plain-data
 * rows (including cyclic track nodes); an empty array means the row is valid.
 * Exceptional read failures (revoked proxies, throwing getters or traps,
 * internal validator errors) throw a TypeError with `cause` (ADR-037).
 *
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row candidate row object
 * @returns {string[]} structured errors (empty when valid)
 */
export function collectSideRowErrors(tableKind, row) {
  try {
    return collectSideRowErrorsInner(tableKind, row);
  } catch (err) {
    throw new TypeError('collectSideRowErrors: validation failed', { cause: err });
  }
}

/**
 * Strictly validate one typed side-table row. Throws TypeError for shape
 * problems and RangeError for out-of-range values (the collected error text
 * decides the class: enum/code/range wording maps to RangeError).
 *
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row candidate row object
 * @returns {true}
 */
function isRangeErrorText(text) {
  if (/unknown side table kind|must be a plain|must be an array|is not a declared field|could not be read|could not be inspected|got (null|undefined|true|false|object|array|symbol|function|"[^"]*")/.test(text)) {
    return false;
  }
  return /must be|exactly|at least|exceeding|non-negative|non-decreasing|in \[0, 1\]|unknown|conflicting|cannot|must not|must contain|must carry|must hold|must name|unset|cyclic|exceeds/.test(text);
}

export function validateSideRow(tableKind, row) {
  const errors = collectSideRowErrors(tableKind, row);
  if (errors.length > 0) {
    const first = errors[0];
    throw isRangeErrorText(first)
      ? new RangeError(`validateSideRow(${String(tableKind)}): ${first}`)
      : new TypeError(`validateSideRow(${String(tableKind)}): ${first}`);
  }
  return true;
}

function collectTablesErrorsInner(tables) {
  const errors = [];
  if (!isPlainRecord(tables)) {
    return [`side tables must be a plain object, got ${describeValue(tables)}`];
  }
  checkUnknownFields(tables, SIDE_TABLE_KIND, 'side tables', errors);
  for (const kind of SIDE_TABLE_KIND) {
    const res = readField(tables, kind, 'side tables', errors);
    if (!res.ok) continue;
    const tableLabel = `side tables.${kind}`;
    if (!safeIsArray(res.value)) {
      errors.push(`${tableLabel} must be an array of rows, got ${describeValue(res.value)}`);
      continue;
    }
    const length = safeArrayLength(res.value);
    if (length < 0) {
      errors.push(`${tableLabel} length could not be read`);
      continue;
    }
    if (length > SIDE_TABLES_V2_MAX_ROWS_PER_TABLE) {
      errors.push(`${tableLabel} has ${length} rows, exceeding the supported limit ${SIDE_TABLES_V2_MAX_ROWS_PER_TABLE}`);
      continue;
    }
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(res.value, i);
      if (!entry.ok) {
        errors.push(`${tableLabel}[${i}] could not be read`);
        continue;
      }
      const rowErrors = collectSideRowErrorsInner(kind, entry.value);
      for (const e of rowErrors) errors.push(`${tableLabel}[${i}]: ${e}`);
    }
  }
  return errors;
}

/**
 * Collect structured validation errors for a whole side-tables container.
 * An empty result means every present table is an array of valid rows.
 * Invalid plain-data containers return non-empty error strings; exceptional
 * read failures throw a TypeError with `cause` (ADR-037 zero fallback).
 *
 * @param {*} tables candidate container from createSideTables()
 * @returns {string[]} structured errors (empty when valid)
 */
export function collectSideTablesErrors(tables) {
  try {
    return collectTablesErrorsInner(tables);
  } catch (err) {
    throw new TypeError('collectSideTablesErrors: validation failed', { cause: err });
  }
}

/**
 * Validate `row`, deduplicate it against the existing rows of `tables`
 * (by canonical content), append a canonical deep copy when new, and
 * return the stable 1-based u32 id (id 0 is reserved for none, matching
 * the StyleRecord v2 ref-word convention). Equal rows always return the
 * same id within one tables container. This is the strictly validating
 * entry point; the runtime emitter uses `addSideRowRuntime` from
 * `style-side-tables-core.mjs` (same dedup/id semantics, no schema
 * validation pass).
 *
 * @param {object} tables container from createSideTables()
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row typed row object (validated strictly)
 * @returns {number} 1-based u32 id
 */
export function addSideRow(tables, tableKind, row) {
  if (typeof tableKind !== 'string' || !OWN.call(SIDE_TABLE_INDEX, tableKind)) {
    throw new TypeError(`addSideRow: unknown side table kind ${String(tableKind)}`);
  }
  validateSideRow(tableKind, row);
  return addSideRowRuntime(tables, tableKind, row);
}
