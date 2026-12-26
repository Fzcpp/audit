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
  TEXT_TRANSFORM,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
} from './style-contract.mjs';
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
  })) {
    checkEnumFromZero(en, name, errors);
  }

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
