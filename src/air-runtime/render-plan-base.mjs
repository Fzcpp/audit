/**
 * AIR runtime RenderPlan shared base primitives: geometry normalization, enum tables, matrix
 * helpers, side-table lookups and generic constants used by the render-plan partitions.
 * Pure functions; no host globals.
 */

import {
  AUX_NONE,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  VISIBILITY,
} from '../air-contracts/style-contract.mjs';
import { resolveTransformPercentMatrix } from '../air-style/transform-percent.mjs';
import { finiteOr, styleV2MetaOf } from './style-record-v2-normalize.mjs';

export { clamp01, finiteOr, normalizeColor4 } from './style-record-v2-normalize.mjs';


const hasOwnProperty = Object.prototype.hasOwnProperty;

const SIDE_REF_KEYS = Object.freeze(Object.assign(Object.create(null), {
  gradient: Object.freeze(['gradient', 'gradients', 'grad']),
  shadow: Object.freeze(['shadow', 'shadows']),
  image: Object.freeze(['image', 'images', 'bgImage', 'bgImages']),
  transform: Object.freeze(['transform', 'transforms']),
}));

const ENUM_KEY_INDEX = new WeakMap();

const MATRIX_STRING_RE = /^matrix\(([^)]*)\)$/;


export const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0]);

export const DEFAULT_UV = Object.freeze([0, 0, 1, 1]);

export const TRANSPARENT = Object.freeze([0, 0, 0, 0]);

export const DEFAULT_COLOR = Object.freeze([0, 0, 0, 1]);

export const ZERO4 = Object.freeze([0, 0, 0, 0]);

export const NO_CLIP = Object.freeze([0, 0, -1, 0]);

export const MAX_DEPTH = 512;

export const RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE = 16;


export const OVERFLOW_BY_NAME = Object.freeze({
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
});


export const DISPLAY_BY_NAME = Object.freeze({
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
});


export const VISIBILITY_BY_NAME = Object.freeze({
  visible: VISIBILITY.VISIBLE,
  hidden: VISIBILITY.HIDDEN,
  collapse: VISIBILITY.COLLAPSE,
});


export const BORDER_STYLE_BY_NAME = Object.freeze({
  none: BORDER_STYLE.NONE,
  solid: BORDER_STYLE.SOLID,
  dashed: BORDER_STYLE.DASHED,
  dotted: BORDER_STYLE.DOTTED,
});


export function enumFrom(value, map, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (hasOwnProperty.call(map, key)) return map[key];
  }
  return fallback;
}


function enumKeyIndex(enumTable) {
  let index = ENUM_KEY_INDEX.get(enumTable);
  if (index === undefined) {
    const byRaw = new Map();
    const byName = new Map();
    const byValue = new Map();
    for (const key of Object.keys(enumTable)) {
      const raw = key.toLowerCase();
      const name = raw.replace(/_/g, '-');
      if (!byRaw.has(raw)) byRaw.set(raw, name);
      if (!byName.has(name)) byName.set(name, name);
      const value = enumTable[key];
      if (!byValue.has(value)) byValue.set(value, name);
    }
    index = { byRaw, byName, byValue };
    ENUM_KEY_INDEX.set(enumTable, index);
  }
  return index;
}


function enumKeyNameUncached(value, enumTable, fallback) {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    for (const key of Object.keys(enumTable)) {
      const name = key.toLowerCase();
      if (name === t || name.replace(/_/g, '-') === t) return name.replace(/_/g, '-');
    }
    return fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.trunc(value);
    for (const key of Object.keys(enumTable)) {
      if (enumTable[key] === n) return key.toLowerCase().replace(/_/g, '-');
    }
  }
  return fallback;
}


// Maps an enum value (number) or CSS keyword string back to its lowercase CSS keyword (`pre-wrap`, `center`, ...).
export function enumKeyName(value, enumTable, fallback) {
  if (typeof enumTable === 'object' && enumTable !== null && Object.isFrozen(enumTable)) {
    const index = enumKeyIndex(enumTable);
    if (typeof value === 'string') {
      const t = value.trim().toLowerCase();
      const raw = index.byRaw.get(t);
      if (raw !== undefined) return raw;
      const name = index.byName.get(t);
      if (name !== undefined) return name;
      return fallback;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const name = index.byValue.get(Math.trunc(value));
      if (name !== undefined) return name;
    }
    return fallback;
  }
  return enumKeyNameUncached(value, enumTable, fallback);
}


export function exactInt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  return fallback;
}


/**
 * Pure: normalize [x, y, w, h] from an array, typed view, or `{x,y,width,height}` / `{left,top,w,h}` object.
 * Returns `{ x, y, w, h }` or null when any component is not finite.
 */
export function normalizeRect(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const w = Number(raw[2]);
    const h = Number(raw[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    return { x, y, w, h };
  }
  if (typeof raw === 'object') {
    const x = raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]);
    const y = raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]);
    const w = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]);
    const h = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]);
    if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number') return null;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    return { x, y, w, h };
  }
  return null;
}


export function normalizeSides4(value, fallback) {
  if (value === undefined || value === null) return [fallback[0], fallback[1], fallback[2], fallback[3]];
  if (typeof value === 'number') {
    const v = finiteOr(value, fallback[0]);
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [finiteOr(Number(value[0]), fallback[0]), finiteOr(Number(value[1]), fallback[1]), finiteOr(Number(value[2]), fallback[2]), finiteOr(Number(value[3]), fallback[3])];
    }
    if (value.length === 2) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      const b = finiteOr(Number(value[1]), fallback[1]);
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      return [a, a, a, a];
    }
  }
  return [fallback[0], fallback[1], fallback[2], fallback[3]];
}


export function normalizeRadius(value) {
  if (value === undefined || value === null) return ZERO4.slice();
  if (typeof value === 'number') {
    const v = Math.max(0, finiteOr(value, 0));
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [
        Math.max(0, finiteOr(Number(value[0]), 0)),
        Math.max(0, finiteOr(Number(value[1]), 0)),
        Math.max(0, finiteOr(Number(value[2]), 0)),
        Math.max(0, finiteOr(Number(value[3]), 0)),
      ];
    }
    if (value.length === 2) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      const b = Math.max(0, finiteOr(Number(value[1]), 0));
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      return [a, a, a, a];
    }
  }
  return [0, 0, 0, 0];
}


function pctPairLive(v) {
  return Array.isArray(v) && (Number(v[0]) !== 0 || Number(v[1]) !== 0);
}


export function matrixRecordCoeffs(raw) {
  if (!raw || typeof raw !== 'object') return false;
  try {
    if (pctPairLive(raw.pctW) || pctPairLive(raw.pctH)) return true;
    if (typeof raw.pctX === 'number' && Number.isFinite(raw.pctX) && raw.pctX !== 0) return true;
    if (typeof raw.pctY === 'number' && Number.isFinite(raw.pctY) && raw.pctY !== 0) return true;
    return !Array.isArray(raw) && !ArrayBuffer.isView(raw) && raw.matrix !== undefined
      && (raw.pctW !== undefined || raw.pctH !== undefined || raw.pctX !== undefined || raw.pctY !== undefined);
  } catch (_coeffError) {
    return false;
  }
}


export function normalizeMatrix(raw, boxWidth, boxHeight, depth = 0) {
  if (!raw || depth > 16) return null;
  try {
    if (matrixRecordCoeffs(raw)) {
      const resolved = resolveTransformPercentMatrix(raw, boxWidth, boxHeight);
      return Array.isArray(resolved) && resolved.length === 6
        ? normalizeMatrix(resolved, boxWidth, boxHeight, depth + 1)
        : null;
    }
    let vals = null;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      vals = raw;
    } else if (typeof raw === 'string') {
      const match = MATRIX_STRING_RE.exec(raw.trim());
      if (match) {
        const parts = match[1].split(',');
        if (parts.length !== 6) return null;
        const out = [0, 0, 0, 0, 0, 0];
        for (let i = 0; i < 6; i++) {
          const v = Number(parts[i].trim());
          if (!Number.isFinite(v)) return null;
          out[i] = v;
        }
        return out;
      }
    } else if (typeof raw === 'object') {
      if (raw.matrix !== undefined) return normalizeMatrix(raw.matrix, boxWidth, boxHeight, depth + 1);
      vals = [raw.a !== undefined ? raw.a : raw[0], raw.b !== undefined ? raw.b : raw[1], raw.c !== undefined ? raw.c : raw[2], raw.d !== undefined ? raw.d : raw[3], raw.tx !== undefined ? raw.tx : (raw.e !== undefined ? raw.e : raw[4]), raw.ty !== undefined ? raw.ty : (raw.f !== undefined ? raw.f : raw[5])];
    }
    if (!vals || vals.length !== 6) return null;
    const out = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 6; i++) {
      const v = Number(vals[i]);
      if (!Number.isFinite(v)) return null;
      out[i] = v;
    }
    return out;
  } catch (_normalizeMatrixError) {
    return null;
  }
}


export function resolveStyleTransformSide(style, sideTables) {
  const ref = style ? style.transformRef : null;
  // An object ref (matrix / `{ matrix, pctW, pctH }` override written by a
  // sampler) mirrors resolveSideRef's object-first semantics and must win over
  // the static v2 row meta copied onto sampled/transitioned style copies.
  if (ref && typeof ref === 'object') return resolveSideRef(sideTables, 'transform', ref);
  const meta = styleV2MetaOf(style);
  if (meta && meta.transform && meta.transform.available) return meta.transform.record;
  return resolveSideRef(sideTables, 'transform', ref);
}


export function resolveStyleShadowGrouped(style, sideTables) {
  const meta = styleV2MetaOf(style);
  if (meta && meta.shadow && meta.shadow.available) {
    const shadowRef = style ? style.shadowRef : null;
    const textRef = style ? style.textShadowRef : null;
    // Sampled animation copies replace `shadowRef`/`textShadowRef` with layer
    // arrays while keeping the static v2 meta (copyStyleV2Meta); the override
    // arrays take precedence over the static v2 layers (including `[]`, an
    // animation to `box-shadow`/`text-shadow: none`).
    const boxLayers = shadowRef && typeof shadowRef === 'object'
      ? (Array.isArray(shadowRef) ? shadowRef : meta.shadow.boxLayers)
      : meta.shadow.boxLayers;
    const textLayers = Array.isArray(textRef) ? textRef : meta.shadow.textLayers;
    if (boxLayers.length === 0 && textLayers.length === 0) return null;
    return { boxShadow: boxLayers, textShadow: textLayers };
  }
  return resolveSideRef(sideTables, 'shadow', style ? style.shadowRef : null);
}


export function resolveStyleShadowSide(style, sideTables) {
  const ref = style ? style.shadowRef : null;
  if (ref && typeof ref === 'object') return resolveSideRef(sideTables, 'shadow', ref);
  const meta = styleV2MetaOf(style);
  if (meta && meta.shadow && meta.shadow.available) {
    return meta.shadow.boxLayers.length > 0 ? { boxShadow: meta.shadow.boxLayers } : null;
  }
  return resolveSideRef(sideTables, 'shadow', ref);
}


export function resolveStyleGradientRaw(style, sideTables) {
  const meta = styleV2MetaOf(style);
  if (meta && meta.gradient && meta.gradient.available) return meta.gradient.raw;
  return resolveSideRef(sideTables, 'gradient', style ? style.gradRef : null);
}


// Min typed-row byte floor for shape detection: v1 80-word rows are 320B and
// v2 128-word rows are 512B, so both match.
const STYLE_RECORD_MIN_BYTES = 320;

export function isStyleRecord(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof ArrayBuffer) return raw.byteLength >= STYLE_RECORD_MIN_BYTES;
  if (ArrayBuffer.isView(raw)) return raw.byteLength >= STYLE_RECORD_MIN_BYTES;
  return Boolean(raw.f32 && raw.u32 && typeof raw.f32.length === 'number');
}


export function cloneExtraValue(value) {
  if (Array.isArray(value)) return value.map(cloneExtraValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneExtraValue(value[key]);
    return out;
  }
  return value;
}


export function resolveSideRef(sideTables, kind, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'object') return ref;
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  if (!sideTables) return null;
  const keys = typeof kind === 'string' && SIDE_REF_KEYS[kind] !== undefined ? SIDE_REF_KEYS[kind] : SIDE_REF_KEYS.transform;
  for (let ki = 0; ki < keys.length; ki++) {
    const table = sideTables[keys[ki]];
    if (table === undefined || table === null) continue;
    if (typeof table === 'function') {
      const value = table(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (Array.isArray(table) || ArrayBuffer.isView(table)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table.get === 'function') {
      const value = table.get(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table === 'object' && hasOwnProperty.call(table, ref)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}


export function numericHandle(ref) {
  return typeof ref === 'number' && Number.isInteger(ref) && ref >= 0 && ref !== AUX_NONE ? ref : -1;
}


export function childrenOf(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return [];
}


export function intersectScreenClip(a, b) {
  const x = Math.max(a[0], b[0]);
  const y = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  return [x, y, Math.max(0, right - x), Math.max(0, bottom - y)];
}
