// Scene assembler: logical component instances + template draw-item templates + slot state
// -> buildDrawPlan items + order-ib orderIndex/slotByteRanges + fixed-pool dirty uploads.
// Pure data layer, browser-safe: no node:* imports, no window/document globals, no WebGL calls.

import { buildDrawPlan } from '../render-plan/order.mjs';
import { buildOrderIb, diffOrderIndex } from '../render-plan/order-ib.mjs';
import { cullItemsByViewport, normalizeViewport, validateCullMargin } from '../render-plan/visibility.mjs';
import { PROGRAM_FAMILY, BLEND_MODE } from '../render-plan/batch-key.mjs';
import {
  createUploadTracker,
  DEFAULT_MAX_MERGE_GAP_BYTES,
} from './dirty-upload.mjs';

export { diffOrderIndex };

// Internal storage: pool slots are 4-byte aligned; instance strides stay at their
// documented sizes (208B vec / 128B tex) while the fixed pool occupies whole spans.
const POOL_SLOT_ALIGNMENT = 4;

function ceilToMultiple(value, multiple) {
  return Math.ceil(value / multiple) * multiple;
}

export const VEC_STRIDE = 208;
export const TEX_STRIDE = 128;
export const DEFAULT_SLOT_SPAN = 256;

// Byte offsets inside a 208-byte VecInstance (docs/02 §5.1).
export const VEC_OFFSETS = Object.freeze({
  RECT: 0,
  MAT_LINEAR: 16,
  MAT_T: 32,
  MAT_T_OPACITY_PRIM: 32,
  OPACITY: 40,
  PRIM_PARAM: 44,
  COLOR: 48,
  R01: 64,
  R23: 80,
  INSETS: 96,
  HR01: 112,
  HR23: 128,
  HOLE_COV_PARAM: 144,
  PARAM_ROW: 156,
  AUX0: 160,
  AUX1: 176,
  AUX2: 192,
});

// Byte offsets inside a 128-byte TexInstance (docs/02 §5.1).
export const TEX_OFFSETS = Object.freeze({
  RECT: 0,
  UV_RECT: 16,
  CLAMP: 32,
  TINT: 48,
  MAT_LINEAR: 64,
  MAT_T_OP: 80,
  OPACITY: 88,
  PARAM: 96,
  AUX_UV: 112,
});

export const FIELD_BINDING_KINDS = Object.freeze([
  'color',
  'progressWidth',
  'visibility',
  'textWidth',
  'rect',
  'gradientRow',
]);

const FIELD_BINDING_KIND_SET = new Set(FIELD_BINDING_KINDS);

const PRIM_MODE_BY_KIND = Object.freeze({
  rect: 0,
  fill: 0,
  ring: 1,
  border: 1,
  gradient: 2,
  dash: 3,
  dashRing: 3,
  dashring: 3,
});

function isTypedArray(value) {
  return value != null && ArrayBuffer.isView(value) && typeof value.length === 'number';
}

function isArrayLike(value) {
  return Array.isArray(value) || isTypedArray(value);
}

function describeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'bigint') return `${value}n`;
    if (typeof value === 'symbol') return value.toString();
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return `array(length=${describeLength(value)})`;
    const tag = Object.prototype.toString.call(value);
    return tag === '[object Object]' ? 'object' : tag;
  } catch {
    return 'unprintable';
  }
}

function describeLength(value) {
  try {
    return String(value.length);
  } catch {
    return 'unknown';
  }
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${describeValue(value)}`);
  }
  return value;
}

function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${describeValue(value)}`);
  }
  return value;
}

function requireId(value, label) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
  throw new TypeError(`${label}: expected non-empty string or finite number, got ${describeValue(value)}`);
}

// Strict numeric coercion for public numeric fields: only real numbers and
// numeric strings pass; BigInt/boolean/hostile objects are rejected without
// invoking user coercion (valueOf/toString/Symbol.toPrimitive) or leaking a
// raw TypeError from Number(BigInt)/String(Symbol).
function coerceFiniteNumber(value, label) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new RangeError(`${label}: expected finite number, got ${describeValue(value)}`);
  }
  return requireFiniteNumber(Number(value), label);
}

function fround(value) {
  const r = Math.fround(value);
  return r === 0 ? 0 : r;
}

// FNV-1a 32 over UTF-16 code units (no string allocation).
function hashStringFNV(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h ^= c & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= (c >>> 8) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const HASH_SCRATCH_BUF = new ArrayBuffer(8);
const HASH_SCRATCH_F64 = new Float64Array(HASH_SCRATCH_BUF);
const HASH_SCRATCH_U32 = new Uint32Array(HASH_SCRATCH_BUF);

// Hash exact IEEE-754 float64 words with FNV-1a 32 (zero string allocation).
function hashNumbersFNV(values, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < values.length; i += 1) {
    HASH_SCRATCH_F64[0] = values[i];
    for (let w = 0; w < 2; w += 1) {
      let word = HASH_SCRATCH_U32[w];
      for (let b = 0; b < 4; b += 1) {
        h ^= word & 0xff;
        h = Math.imul(h, 0x01000193);
        word >>>= 8;
      }
    }
  }
  return h >>> 0;
}

function numericArraysEqual(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    if (av !== bv && !(av === 0 && bv === 0)) return false;
  }
  return true;
}

function canonicalNumberKey(value) {
  return value === 0 ? 0 : value;
}

// Normalize a 2D affine world matrix to 6 f32 numbers, identity when absent.
function normalizeWorldNumbers(world) {
  if (world === undefined || world === null) return [1, 0, 0, 1, 0, 0];
  if (!isArrayLike(world) || world.length < 6) {
    throw new TypeError('clip entry world: expected [a,b,c,d,e,f] array');
  }
  const out = [];
  for (let i = 0; i < 6; i += 1) {
    const v = fround(coerceFiniteNumber(world[i], `world[${i}]`));
    out.push(v);
  }
  return out;
}

function readRectEdges(rectInput, label) {
  const rect = (rectInput && typeof rectInput === 'object' && !isArrayLike(rectInput)
    && rectInput.rect === undefined && rectInput.geometry === undefined
    && (rectInput.x !== undefined || rectInput.x0 !== undefined || rectInput.left !== undefined))
    ? rectInput
    : rectInput;
  if (isArrayLike(rect)) {
    if (rect.length !== 4) throw new RangeError(`${label}: rect array must be [x, y, w, h]`);
    const x = coerceFiniteNumber(rect[0], `${label}[0]`);
    const y = coerceFiniteNumber(rect[1], `${label}[1]`);
    const w = coerceFiniteNumber(rect[2], `${label}[2]`);
    const h = coerceFiniteNumber(rect[3], `${label}[3]`);
    const x1 = requireFiniteNumber(x + w, `${label}.x1`);
    const y1 = requireFiniteNumber(y + h, `${label}.y1`);
    return [x, y, x1, y1];
  }
  if (rect && typeof rect === 'object') {
    if (rect.x0 !== undefined || rect.x1 !== undefined) {
      const x0 = coerceFiniteNumber(rect.x0, `${label}.x0`);
      const y0 = coerceFiniteNumber(rect.y0, `${label}.y0`);
      const x1 = coerceFiniteNumber(rect.x1, `${label}.x1`);
      const y1 = coerceFiniteNumber(rect.y1, `${label}.y1`);
      return [x0, y0, x1, y1];
    }
    const x = rect.x !== undefined ? rect.x : (rect.left !== undefined ? rect.left : 0);
    const y = rect.y !== undefined ? rect.y : (rect.top !== undefined ? rect.top : 0);
    const w = rect.width !== undefined ? rect.width : (rect.w !== undefined ? rect.w : undefined);
    const h = rect.height !== undefined ? rect.height : (rect.h !== undefined ? rect.h : undefined);
    const fx = coerceFiniteNumber(x, `${label}.x`);
    const fy = coerceFiniteNumber(y, `${label}.y`);
    const fw = coerceFiniteNumber(w, `${label}.width`);
    const fh = coerceFiniteNumber(h, `${label}.height`);
    const fx1 = requireFiniteNumber(fx + fw, `${label}.x1`);
    const fy1 = requireFiniteNumber(fy + fh, `${label}.y1`);
    return [fx, fy, fx1, fy1];
  }
  throw new TypeError(`${label}: unsupported rect shape`);
}

function normalizeRadiiNumbers(entry, boxW, boxH) {
  const raw = entry.radii !== undefined && entry.radii !== null ? entry.radii
    : (entry.radius !== undefined && entry.radius !== null ? entry.radius : undefined);
  if (raw === undefined) {
    let radiusRaw = entry.style && typeof entry.style === 'object' ? entry.style.borderRadius : undefined;
    if (radiusRaw !== undefined && radiusRaw !== null && typeof radiusRaw !== 'object') {
      if (typeof radiusRaw === 'string') {
        const tok = radiusRaw.trim().split(/\s+/)[0] || '0';
        if (tok.endsWith('%')) {
          const pct = (Number.parseFloat(tok) || 0) / 100;
          radiusRaw = { pxW: pct * boxW, pxH: pct * boxH };
        } else {
          radiusRaw = Number.parseFloat(tok) || 0;
        }
      }
      if (typeof radiusRaw === 'number') {
        return new Array(8).fill(fround(Math.max(0, requireFiniteNumber(radiusRaw, 'clip entry radius'))));
      }
      if (radiusRaw && typeof radiusRaw === 'object' && radiusRaw.pxW !== undefined) {
        const pxW = fround(Math.max(0, coerceFiniteNumber(radiusRaw.pxW, 'clip entry radius.pxW')));
        const pxH = fround(Math.max(0, coerceFiniteNumber(radiusRaw.pxH, 'clip entry radius.pxH')));
        return new Array(8).fill(0).map((_, i) => (i % 2 === 0 ? pxW : pxH));
      }
    }
    return new Array(8).fill(0);
  }
  if (typeof raw === 'number') {
    const v = fround(Math.max(0, requireFiniteNumber(raw, 'clip entry radius')));
    return [v, v, v, v, v, v, v, v];
  }
  if (isArrayLike(raw)) {
    if (raw.length === 8) return Array.from(raw, (v, i) => fround(Math.max(0, coerceFiniteNumber(v, `radii[${i}]`))));
    if (raw.length === 4) {
      const out = [];
      for (let i = 0; i < 4; i += 1) {
        const p = raw[i];
        if (typeof p === 'number' || typeof p === 'string') {
          const v = fround(Math.max(0, coerceFiniteNumber(p, `radii[${i}]`)));
          out.push(v, v);
        } else if (isArrayLike(p) && p.length === 2) {
          out.push(
            fround(Math.max(0, coerceFiniteNumber(p[0], `radii[${i}][0]`))),
            fround(Math.max(0, coerceFiniteNumber(p[1], `radii[${i}][1]`))),
          );
        } else {
          throw new TypeError(`radii[${i}]: expected number or [rx, ry]`);
        }
      }
      return out;
    }
    if (raw.length === 2 && (typeof raw[0] === 'number' || typeof raw[0] === 'string')) {
      const a = fround(Math.max(0, coerceFiniteNumber(raw[0], 'radii[0]')));
      const b = fround(Math.max(0, coerceFiniteNumber(raw[1], 'radii[1]')));
      return [a, b, a, b, a, b, a, b];
    }
  }
  throw new TypeError('clip entry radii: expected number, 2-number pair, 8 numbers, or 4 [rx,ry] pairs');
}

// Convert one clip entry into an immutable numeric record (no JSON.stringify).
// Layout: [flags, rect[4], world[6], radii[8], clipPathHash, clipPathLength] = 22 numbers.
const CLIP_ENTRY_WORD_COUNT = 22;

export function canonicalClipEntryNumbers(entry, translateX = 0, translateY = 0) {
  if (entry === null || entry === undefined || entry === false) return null;
  if (typeof entry !== 'object') throw new TypeError('clip entry must be an object');
  const tx = coerceFiniteNumber(translateX, 'clip.translateX');
  const ty = coerceFiniteNumber(translateY, 'clip.translateY');
  let flags = entry.flags !== undefined ? requireNonNegativeInt(entry.flags, 'clip.flags') : 0;
  if (flags > 7) throw new RangeError(`clip.flags: expected 0..7, got ${flags}`);
  const setBit = (mask, val) => {
    if (val === undefined) return;
    flags = val ? (flags | mask) : (flags & ~mask);
  };
  setBit(1, entry.isRadiusShape !== undefined ? entry.isRadiusShape : entry.radiusShape);
  setBit(2, entry.isClipShape !== undefined ? entry.isClipShape : entry.clipShape);
  if (entry.clipPathOnly !== undefined) setBit(2, Boolean(entry.clipPathOnly));
  if (entry.clipPathOnly && entry.flags === undefined) flags &= ~1;

  const rawRect = entry.rect !== undefined ? entry.rect : (entry.geometry !== undefined ? entry.geometry : entry);
  const edges = readRectEdges(rawRect, 'clip.rect');
  const x0 = fround(requireFiniteNumber(edges[0] + tx, 'clip.rect.x0'));
  const y0 = fround(requireFiniteNumber(edges[1] + ty, 'clip.rect.y0'));
  const x1 = fround(requireFiniteNumber(edges[2] + tx, 'clip.rect.x1'));
  const y1 = fround(requireFiniteNumber(edges[3] + ty, 'clip.rect.y1'));
  const world = normalizeWorldNumbers(entry.world);
  const hasWorld = world[0] !== 1 || world[1] !== 0 || world[2] !== 0 || world[3] !== 1 || world[4] !== 0 || world[5] !== 0;
  flags = hasWorld ? (flags | 4) : (flags & ~4);
  const radii = normalizeRadiiNumbers(entry, Math.max(0, x1 - x0), Math.max(0, y1 - y0));

  let clipPath = entry.clipPath;
  if (clipPath === undefined && entry.style && typeof entry.style === 'object') clipPath = entry.style.clipPath;
  let pathHash = 0;
  let pathLen = 0;
  if (clipPath !== undefined && clipPath !== null && clipPath !== false && clipPath !== 'none') {
    const text = typeof clipPath === 'string'
      ? clipPath.trim().replace(/\s+/g, ' ')
      : `${hashNumbersFNV(collectNumericLeaves(clipPath))}:${typeof clipPath}`;
    if (text.length > 0) {
      pathHash = hashStringFNV(text);
      pathLen = text.length;
      flags |= 2;
    }
  }

  const out = new Float64Array(CLIP_ENTRY_WORD_COUNT);
  out[0] = flags;
  out[1] = x0;
  out[2] = y0;
  out[3] = x1;
  out[4] = y1;
  for (let i = 0; i < 6; i += 1) out[5 + i] = world[i];
  for (let i = 0; i < 8; i += 1) out[11 + i] = radii[i];
  out[19] = pathHash;
  out[20] = pathLen;
  out[21] = hashNumbersFNV(out.subarray(0, 21), 0x01000193);
  return out;
}

function collectNumericLeaves(value, out = [], seen = new Set()) {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push(canonicalNumberKey(value));
    return out;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return out;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const v of value) collectNumericLeaves(v, out, seen);
    } else {
      for (const k of Object.keys(value).sort()) collectNumericLeaves(value[k], out, seen);
    }
  }
  return out;
}

// Deterministic numeric ClipInterner (docs/03 §5.2, INV-15):
// - Interns canonical numeric entries first (hash bucket + length/element-wise exact check).
// - Builds a prefix trie keyed by (parentClipSetId, shapeId) integer pairs in nested Maps,
//   so equal chains always share the same sequential integer clipSetId regardless of array
//   reference identity or intern insertion order, and non-empty chains never return 0.
export class NumericClipInterner {
  constructor() {
    this._shapes = [null]; // shapeId 0 is reserved for "no shape"; real shapes start at 1.
    this._shapeBuckets = new Map(); // hash -> shapeId[]
    this._nodes = [{ parentId: -1, shapeId: -1, children: new Map(), chainNumbers: new Float64Array(0), depth: 0 }];
    this._chainHashes = [0];
  }

  get size() {
    return this._nodes.length - 1;
  }

  get shapeCount() {
    return this._shapes.length - 1;
  }

  internShape(entry) {
    const nums = canonicalClipEntryNumbers(entry);
    if (!nums) return 0;
    const hash = hashNumbersFNV(nums);
    let bucket = this._shapeBuckets.get(hash);
    if (bucket) {
      for (const shapeId of bucket) {
        if (numericArraysEqual(this._shapes[shapeId], nums)) return shapeId;
      }
    } else {
      bucket = [];
      this._shapeBuckets.set(hash, bucket);
    }
    const shapeId = this._shapes.length;
    this._shapes.push(Float64Array.from(nums));
    bucket.push(shapeId);
    return shapeId;
  }

  _internChild(parentId, shapeId) {
    if (shapeId === 0) return parentId;
    const node = this._nodes[parentId];
    let next = node.children.get(shapeId);
    if (next !== undefined) return next;
    const parentNums = node.chainNumbers;
    const shapeNums = this._shapes[shapeId];
    const merged = new Float64Array(parentNums.length + shapeNums.length);
    merged.set(parentNums, 0);
    merged.set(shapeNums, parentNums.length);
    next = this._nodes.length;
    this._nodes.push({
      parentId,
      shapeId,
      children: new Map(),
      chainNumbers: merged,
      depth: node.depth + 1,
    });
    this._chainHashes.push(hashNumbersFNV(merged));
    node.children.set(shapeId, next);
    return next;
  }

  internClipSet(clips) {
    if (clips === undefined || clips === null) return 0;
    if (!isArrayLike(clips)) {
      throw new TypeError('internClipSet: clips must be an array of clip entries');
    }
    if (clips.length === 0) return 0;
    let id = 0;
    for (let i = 0; i < clips.length; i += 1) {
      const shapeId = this.internShape(clips[i]);
      id = this._internChild(id, shapeId);
    }
    return id;
  }

  intern(clips) {
    return this.internClipSet(clips);
  }

  internNumericChain(numbersArray) {
    if (numbersArray === undefined || numbersArray === null) return 0;
    if (!isArrayLike(numbersArray)) {
      throw new TypeError('internNumericChain: numbersArray must be an array of numeric arrays');
    }
    let id = 0;
    for (let i = 0; i < numbersArray.length; i += 1) {
      const nums = numbersArray[i];
      if (!nums) continue;
      const shapeId = this._shapeIdFromNumbers(nums);
      id = this._internChild(id, shapeId);
    }
    return id;
  }

  _shapeIdFromNumbers(nums) {
    if (!isArrayLike(nums)) {
      throw new TypeError('_shapeIdFromNumbers: expected numeric array');
    }
    const normalized = new Float64Array(nums.length);
    for (let i = 0; i < nums.length; i += 1) {
      normalized[i] = canonicalNumberKey(coerceFiniteNumber(nums[i], `numbers[${i}]`));
    }
    const hash = hashNumbersFNV(normalized);
    let bucket = this._shapeBuckets.get(hash);
    if (bucket) {
      for (const shapeId of bucket) {
        if (numericArraysEqual(this._shapes[shapeId], normalized)) return shapeId;
      }
    } else {
      bucket = [];
      this._shapeBuckets.set(hash, bucket);
    }
    const shapeId = this._shapes.length;
    this._shapes.push(Float64Array.from(normalized));
    bucket.push(shapeId);
    return shapeId;
  }

  lookup(clips) {
    if (clips === undefined || clips === null) return 0;
    if (!isArrayLike(clips)) {
      throw new TypeError('lookup: clips must be an array of clip entries');
    }
    if (clips.length === 0) return 0;
    let id = 0;
    for (let i = 0; i < clips.length; i += 1) {
      const nums = canonicalClipEntryNumbers(clips[i]);
      if (!nums) continue;
      const hash = hashNumbersFNV(nums);
      const bucket = this._shapeBuckets.get(hash);
      let shapeId = 0;
      if (bucket) {
        for (const sid of bucket) {
          if (numericArraysEqual(this._shapes[sid], nums)) {
            shapeId = sid;
            break;
          }
        }
      }
      if (shapeId === 0) return 0;
      const next = this._nodes[id].children.get(shapeId);
      if (next === undefined) return 0;
      id = next;
    }
    return id;
  }

  getChain(id) {
    if (!Number.isInteger(id) || id < 0 || id >= this._nodes.length) return null;
    const node = this._nodes[id];
    if (id === 0) return Object.freeze([]);
    const chain = [];
    let cur = id;
    const rev = [];
    while (cur > 0) {
      rev.push(this._shapes[this._nodes[cur].shapeId]);
      cur = this._nodes[cur].parentId;
    }
    for (let i = rev.length - 1; i >= 0; i -= 1) {
      const n = rev[i];
      chain.push(Object.freeze({
        flags: n[0],
        rect: Object.freeze([n[1], n[2], n[3] - n[1], n[4] - n[2]]),
        world: Object.freeze(Array.from(n.subarray(5, 11))),
        radii: Object.freeze(Array.from(n.subarray(11, 19))),
        numbers: Float64Array.from(n),
      }));
    }
    return Object.freeze(chain);
  }

  getNumbers(id) {
    if (!Number.isInteger(id) || id < 0 || id >= this._nodes.length) return null;
    return Float64Array.from(this._nodes[id].chainNumbers);
  }
}

export function createNumericClipInterner() {
  return new NumericClipInterner();
}

export { NumericClipInterner as ClipInterner, createNumericClipInterner as createClipInterner };

export function normalizeColorValue(value, label = 'color') {
  if (isArrayLike(value)) {
    if (value.length !== 3 && value.length !== 4) {
      throw new RangeError(`${label}: expected [r,g,b] or [r,g,b,a]`);
    }
    const r = coerceFiniteNumber(value[0], `${label}[0]`);
    const g = coerceFiniteNumber(value[1], `${label}[1]`);
    const b = coerceFiniteNumber(value[2], `${label}[2]`);
    const a = value.length === 4 ? coerceFiniteNumber(value[3], `${label}[3]`) : 1;
    return [r, g, b, a];
  }
  if (value && typeof value === 'object') {
    if (value.r !== undefined) {
      return [
        coerceFiniteNumber(value.r, `${label}.r`),
        coerceFiniteNumber(value.g, `${label}.g`),
        coerceFiniteNumber(value.b, `${label}.b`),
        value.a !== undefined ? coerceFiniteNumber(value.a, `${label}.a`) : 1,
      ];
    }
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (s.startsWith('#')) {
      const hex = s.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        if (!/^[0-9a-f]+$/i.test(hex)) {
          throw new RangeError(`${label}: unsupported color string ${JSON.stringify(value)}`);
        }
        const r = Number.parseInt(hex[0] + hex[0], 16) / 255;
        const g = Number.parseInt(hex[1] + hex[1], 16) / 255;
        const b = Number.parseInt(hex[2] + hex[2], 16) / 255;
        const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
        return [r, g, b, a];
      }
      if (hex.length === 6 || hex.length === 8) {
        if (!/^[0-9a-f]+$/i.test(hex)) {
          throw new RangeError(`${label}: unsupported color string ${JSON.stringify(value)}`);
        }
        const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
        const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
        const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
        const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
        return [r, g, b, a];
      }
    }
    const m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (m) {
      const parts = m[1].split(',').map((p) => Number.parseFloat(p.trim()));
      if (parts.length >= 3 && parts.every((v) => Number.isFinite(v))) {
        const toUnit = (v) => (v > 1 ? v / 255 : v);
        return [toUnit(parts[0]), toUnit(parts[1]), toUnit(parts[2]), parts.length >= 4 ? parts[3] : 1];
      }
    }
    const namedKey = s.toLowerCase();
    const named = Object.prototype.hasOwnProperty.call(NAMED_COLORS, namedKey) ? NAMED_COLORS[namedKey] : undefined;
    if (named) return named.slice();
    throw new RangeError(`${label}: unsupported color string ${JSON.stringify(value)}`);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Treat bare numeric color as grayscale [v, v, v, 1].
    return [value, value, value, 1];
  }
  throw new TypeError(`${label}: unsupported color value`);
}

const NAMED_COLORS = Object.freeze({
  transparent: [0, 0, 0, 0],
  white: [1, 1, 1, 1],
  black: [0, 0, 0, 1],
  red: [1, 0, 0, 1],
  green: [0, 0.5019607843137255, 0, 1],
  blue: [0, 0, 1, 1],
});

export function normalizeProgressValue(value, label = 'progress') {
  let num = value;
  if (typeof num === 'string' && num.trim().endsWith('%')) {
    num = Number.parseFloat(num.trim()) / 100;
  } else if (typeof num === 'string' && num.trim() !== '') {
    num = Number(num.trim());
  } else if (typeof num !== 'number') {
    throw new RangeError(`${label}: expected finite number, got ${describeValue(num)}`);
  }
  requireFiniteNumber(num, label);
  return num < 0 ? 0 : (num > 1 ? 1 : num);
}

// Unset/cleared progress slots fall back to the binding default when present,
// otherwise to null, which both the plan and the pool bytes render as the
// static local rect geometry.
function resolveProgressBindingValue(binding, value) {
  if (value !== undefined && value !== null) return value;
  if (binding.defaultValue !== undefined && binding.defaultValue !== null) return binding.defaultValue;
  return null;
}

export function normalizeColorAlpha(value) {
  try {
    return normalizeColorValue(value)[3];
  } catch {
    return null;
  }
}

export function normalizeVisibilityValue(value) {
  if (value === false || value === 0 || value === 'hidden' || value === 'none' || value === null) return false;
  if (value === true || value === 1 || value === 'visible') return true;
  if (typeof value === 'number') return value !== 0 && value > 0;
  return Boolean(value);
}

function defineCloneProperty(out, key, value) {
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function valuesEqual(a, b) {
  return valuesEqualSeen(a, b, new Map());
}

function valuesEqualSeen(a, b, seen) {
  if (Object.is(a, b) || a === b) return true;
  if (typeof a !== typeof b) return false;
  try {
    if (isArrayLike(a) && isArrayLike(b)) {
      if (a.length !== b.length) return false;
      const paired = seen.get(a);
      if (paired !== undefined) return paired === b;
      seen.set(a, b);
      const ba = seen.get(b);
      if (ba !== undefined && ba !== a) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!valuesEqualSeen(a[i], b[i], seen)) return false;
      }
      return true;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      const paired = seen.get(a);
      if (paired !== undefined) return paired === b;
      seen.set(a, b);
      const ba = seen.get(b);
      if (ba !== undefined && ba !== a) return false;
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (const k of ka) {
        if (!Object.prototype.hasOwnProperty.call(b, k) || !valuesEqualSeen(a[k], b[k], seen)) return false;
      }
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function cloneValue(value) {
  return cloneValueSeen(value, new Map());
}

function cloneValueSeen(value, seen) {
  if (isArrayLike(value)) {
    if (seen.has(value)) return seen.get(value);
    const out = Array.from(value);
    seen.set(value, out);
    for (let i = 0; i < out.length; i += 1) {
      const child = out[i];
      if (child && typeof child === 'object') out[i] = cloneValueSeen(child, seen);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return seen.get(value);
    const out = {};
    seen.set(value, out);
    for (const k of Object.keys(value)) {
      defineCloneProperty(out, k, cloneValueSeen(value[k], seen));
    }
    return out;
  }
  return value;
}

function cloneClipChain(chain) {
  if (chain === undefined || chain === null) return null;
  if (!Array.isArray(chain) && !isArrayLike(chain)) {
    throw new TypeError('clip chain must be an array of clip entries');
  }
  return Object.freeze(Array.from(chain, (entry) => (
    entry && typeof entry === 'object' ? freezeDeepClonedValue(entry) : entry
  )));
}

function freezeDeepClonedValue(value) {
  const cloned = cloneValue(value);
  freezeDeepInPlace(cloned, new Set());
  return cloned;
}

function freezeDeepInPlace(value, seen) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const child = value[i];
      if (child && typeof child === 'object') freezeDeepInPlace(child, seen);
    }
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child && typeof child === 'object') freezeDeepInPlace(child, seen);
  }
  return Object.freeze(value);
}

function defaultByteLengthForKind(kind, _fieldByteOffset, binding) {
  if (binding.byteLength !== undefined) return requirePositiveInt(binding.byteLength, 'binding.byteLength');
  if (binding.byteSize !== undefined) return requirePositiveInt(binding.byteSize, 'binding.byteSize');
  switch (kind) {
    case 'color':
    case 'rect':
      return 16;
    case 'progressWidth':
    case 'textWidth':
      return binding.wholeRect === true || binding.rectSpan === true ? 16 : 4;
    case 'gradientRow':
    case 'visibility':
    case 'opacity':
      return 4;
    default:
      throw new RangeError(`Unsupported field binding kind: ${String(kind)}`);
  }
}

function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function defaultFieldByteOffsetForKind(kind, programFamily) {
  const isTex = programFamily === 'tex-b' || programFamily === 'clip-text-b';
  switch (kind) {
    case 'color':
      return isTex ? TEX_OFFSETS.TINT : VEC_OFFSETS.COLOR;
    case 'progressWidth':
    case 'textWidth':
      return isTex ? TEX_OFFSETS.RECT + 8 : VEC_OFFSETS.RECT + 8;
    case 'rect':
      return isTex ? TEX_OFFSETS.RECT : VEC_OFFSETS.RECT;
    case 'gradientRow':
      return isTex ? TEX_OFFSETS.PARAM + 4 : VEC_OFFSETS.PARAM_ROW;
    case 'opacity':
      return isTex ? TEX_OFFSETS.OPACITY : VEC_OFFSETS.OPACITY;
    case 'visibility':
      return null;
    default:
      return 0;
  }
}

function normalizeBinding(rawBinding, templateItem, programFamily, label) {
  if (!rawBinding || typeof rawBinding !== 'object') {
    throw new TypeError(`${label}: field binding must be an object`);
  }
  const slotName = requireId(
    rawBinding.slotName !== undefined ? rawBinding.slotName : rawBinding.name,
    `${label}.slotName`,
  );
  const kind = rawBinding.kind !== undefined ? rawBinding.kind : 'color';
  if (!FIELD_BINDING_KIND_SET.has(kind) && kind !== 'opacity' && kind !== 'alpha') {
    throw new RangeError(`${label}.kind: unsupported binding kind ${String(kind)}`);
  }
  let fieldByteOffset = rawBinding.fieldByteOffset !== undefined
    ? rawBinding.fieldByteOffset
    : (rawBinding.byteOffset !== undefined
      ? rawBinding.byteOffset
      : defaultFieldByteOffsetForKind(kind === 'alpha' ? 'opacity' : kind, programFamily));
  if (kind === 'visibility' && (fieldByteOffset === null || fieldByteOffset === undefined)) {
    fieldByteOffset = null;
  } else {
    requireNonNegativeInt(fieldByteOffset, `${label}.fieldByteOffset`);
  }
  const byteLength = defaultByteLengthForKind(kind, fieldByteOffset, rawBinding);
  if (fieldByteOffset !== null && fieldByteOffset + byteLength > (isTexFamily(programFamily) ? TEX_STRIDE : VEC_STRIDE)) {
    throw new RangeError(`${label}: binding byte range exceeds instance stride`);
  }

  let trackWidth = rawBinding.trackWidth !== undefined ? rawBinding.trackWidth
    : (rawBinding.maxWidth !== undefined ? rawBinding.maxWidth
      : (rawBinding.fullWidth !== undefined ? rawBinding.fullWidth
        : (rawBinding.baseWidth !== undefined ? rawBinding.baseWidth
          : (rawBinding.trackInnerWidth !== undefined ? rawBinding.trackInnerWidth : undefined))));
  if (trackWidth === undefined && templateItem.localRect) trackWidth = templateItem.localRect[2];
  if (trackWidth !== undefined) trackWidth = requireFiniteNumber(Number(trackWidth), `${label}.trackWidth`);

  const defaultValue = rawBinding.defaultValue !== undefined ? rawBinding.defaultValue
    : (rawBinding.default !== undefined ? rawBinding.default : undefined);

  return Object.freeze({
    slotName,
    kind: kind === 'alpha' ? 'opacity' : kind,
    fieldByteOffset,
    byteLength,
    trackWidth,
    minWidth: rawBinding.minWidth !== undefined ? requireFiniteNumber(rawBinding.minWidth, 'minWidth') : 0,
    round: rawBinding.round === true,
    rectLayout: rawBinding.rectLayout || 'edges',
    clipByteOffset: rawBinding.clipByteOffset !== undefined ? requireNonNegativeInt(rawBinding.clipByteOffset, 'clipByteOffset') : null,
    clipByteLength: rawBinding.clipByteLength !== undefined ? requirePositiveInt(rawBinding.clipByteLength, 'clipByteLength') : 4,
    scaleX: rawBinding.scaleX === true,
    valueScale: rawBinding.valueScale !== undefined ? requireFiniteNumber(rawBinding.valueScale, 'valueScale') : 1,
    valueOffset: rawBinding.valueOffset !== undefined ? requireFiniteNumber(rawBinding.valueOffset, 'valueOffset') : 0,
    defaultValue: defaultValue !== undefined ? cloneValue(defaultValue) : undefined,
  });
}

function isTexFamily(programFamily) {
  return programFamily === 'tex-b' || programFamily === 'clip-text-b';
}

function normalizeLocalRect(localRect, label) {
  if (!isArrayLike(localRect) || localRect.length !== 4) {
    throw new RangeError(`${label}: localRect must be [x, y, w, h]`);
  }
  const lx = requireFiniteNumber(Number(localRect[0]), `${label}[0]`);
  const ly = requireFiniteNumber(Number(localRect[1]), `${label}[1]`);
  const lw = requireFiniteNumber(Number(localRect[2]), `${label}[2]`);
  const lh = requireFiniteNumber(Number(localRect[3]), `${label}[3]`);
  requireFiniteNumber(lx + lw, `${label}.x1`);
  requireFiniteNumber(ly + lh, `${label}.y1`);
  return Object.freeze([lx, ly, lw, lh]);
}

// Single shared mirror of order.mjs normalizeZInfo spellings/precedence for
// every builder-side z validation site (template registration, the resolved
// extraItemFields merge in _buildPlanItem). If order.mjs ever adds a spelling
// these sets are the one place to extend; there is no fourth partial copy.
const ZCLASS_NEGATIVE_KEYS = new Set(['negative', 'neg', 'negative-z', '-1']);
const ZCLASS_ZERO_KEYS = new Set(['zero', 'normal', 'flow', '0']);
const ZCLASS_POSITIVE_KEYS = new Set(['positive', 'pos', 'positive-z', '1']);
const ZCLASS_TEXTPASS_KEYS = new Set(['textpass', 'text-pass', 'text_pass', 'text-pass-only', 'textpassonly']);

// Validate a (zIndex, zClass) pair with order.mjs normalizeZInfo precedence:
// a present zIndex must be a finite number and makes zClass inert (never
// inspected); otherwise zClass must be null/undefined, a finite number, or
// one of the accepted string spellings. Any other type is a TypeError.
function validateZFields(zIndex, zClass, label) {
  if (zIndex !== undefined && zIndex !== null) {
    requireFiniteNumber(zIndex, `${label}.zIndex`);
    return;
  }
  if (zClass === undefined || zClass === null) return;
  if (typeof zClass === 'number') {
    requireFiniteNumber(zClass, `${label}.zClass`);
    return;
  }
  if (typeof zClass === 'string') {
    const key = zClass.trim().toLowerCase();
    if (ZCLASS_NEGATIVE_KEYS.has(key) || ZCLASS_ZERO_KEYS.has(key)
      || ZCLASS_POSITIVE_KEYS.has(key) || ZCLASS_TEXTPASS_KEYS.has(key)) return;
    throw new RangeError(`${label}: unsupported zClass ${JSON.stringify(zClass)}`);
  }
  throw new TypeError(`${label}: unsupported zClass ${String(zClass)}`);
}

// Numeric z for one template, derived through the same spelling sets
// validateZFields accepts (order.mjs normalizeZInfo values: negative -1,
// zero/textPass 0, positive 1, numeric zClass as-is).
function zIndexFromZClass(zIndex, zClass) {
  if (zIndex !== undefined && zIndex !== null) return zIndex;
  if (typeof zClass === 'number') return zClass;
  if (typeof zClass === 'string') {
    const key = zClass.trim().toLowerCase();
    if (ZCLASS_NEGATIVE_KEYS.has(key)) return -1;
    if (ZCLASS_POSITIVE_KEYS.has(key)) return 1;
  }
  return 0;
}

// Validate the resolved sort fields of a finished plan item (template fields
// after the extraItemFields merge) exactly as order.mjs normalizeZInfo /
// requireBoolean would see them.
function validateResolvedPlanItemSortFields(item) {
  const label = `plan item ${String(item && item.id)}`;
  if (typeof item.positioned !== 'boolean') {
    throw new TypeError(`${label}.positioned: expected boolean, got ${typeof item.positioned}`);
  }
  validateZFields(item.zIndex, item.zClass, label);
}

function normalizeTemplateItem(raw, index, templateId) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError(`registerTemplateDrawItems(${String(templateId)})[${index}]: expected object`);
  }
  const label = `template ${String(templateId)} item ${index}`;
  const localRect = normalizeLocalRect(raw.localRect !== undefined ? raw.localRect : raw.rect, `${label}.localRect`);
  const programFamily = raw.programFamily !== undefined ? raw.programFamily
    : (raw.programKind !== undefined ? raw.programKind : PROGRAM_FAMILY.VEC_A);
  const programFamilyNormalized = typeof programFamily === 'number' ? programFamily : String(programFamily);
  const blendMode = raw.blendMode !== undefined ? raw.blendMode : BLEND_MODE.STRAIGHT_ALPHA;
  const textureSet = raw.textureSet !== undefined ? raw.textureSet : 0;
  const primitiveKind = raw.primitiveKind !== undefined ? raw.primitiveKind : 'rect';
  let primMode = raw.primMode !== undefined ? raw.primMode : PRIM_MODE_BY_KIND[primitiveKind];
  if (primMode === undefined) primMode = 0;
  requireNonNegativeInt(primMode, `${label}.primMode`);

  const clipChainLocal = raw.clipChainLocal !== undefined
    ? raw.clipChainLocal
    : (raw.clipChain !== undefined ? raw.clipChain : null);
  if (clipChainLocal !== null && !isArrayLike(clipChainLocal)) {
    throw new TypeError(`${label}.clipChainLocal: expected array of clip entries`);
  }

  const fieldBindingsRaw = raw.fieldBindings !== undefined ? raw.fieldBindings : [];
  if (!isArrayLike(fieldBindingsRaw)) throw new TypeError(`${label}.fieldBindings: expected array`);
  const fieldBindings = Array.from(fieldBindingsRaw, (b, bi) =>
    normalizeBinding(b, { localRect }, programFamilyNormalized, `${label}.fieldBindings[${bi}]`));

  let positioned = raw.positioned;
  if (positioned === undefined) positioned = raw.isOutOfFlow === true;
  if (typeof positioned !== 'boolean') throw new TypeError(`${label}.positioned: expected boolean`);

  const requireTemplateBoolean = (value, field) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') throw new TypeError(`${label}.${field}: expected boolean`);
    return value;
  };
  const liveBarrier = requireTemplateBoolean(raw.liveBarrier, 'liveBarrier');
  const canvasBarrier = requireTemplateBoolean(raw.canvasBarrier, 'canvasBarrier');
  if (liveBarrier === true && canvasBarrier === true) {
    throw new RangeError(`${label}: liveBarrier and canvasBarrier are mutually exclusive`);
  }

  // Fail-closed z validation mirroring order.mjs normalizeZInfo, so an invalid
  // zClass/zIndex is rejected at registration instead of only surfacing (or,
  // on the anchored neutralization path in commitFrame, being silently
  // overwritten) at commit time. order.mjs lets a finite zIndex take
  // precedence over zClass, so a bogus zClass string is accepted when a
  // finite zIndex is present; everything else follows normalizeZInfo exactly.
  const templateZIndex = raw.zIndex !== undefined && raw.zIndex !== null
    ? requireFiniteNumber(raw.zIndex, `${label}.zIndex`)
    : undefined;
  // Fall back to the raw zIndex so the emitted plan item carries a numeric
  // zClass mirroring the template's own z; without it a bogus extraItemFields
  // zClass would be masked by the emitted zIndex: 0.
  const templateZClassRaw = raw.zClass !== undefined ? raw.zClass : (raw.zIndex !== undefined ? raw.zIndex : 'zero');
  validateZFields(templateZIndex, templateZClassRaw, label);

  let passIsland = raw.passIsland !== undefined ? raw.passIsland : null;
  let itemGroupChain = raw.renderGroupChain !== undefined && raw.renderGroupChain !== null
    ? (Array.isArray(raw.renderGroupChain) ? raw.renderGroupChain.slice() : [raw.renderGroupChain])
    : [];
  if (passIsland === null && raw.opacityGroupId !== undefined && raw.opacityGroupId !== null) {
    const gid = raw.opacityGroupId;
    if (typeof gid === 'number' && Number.isInteger(gid) && gid >= 1 && gid <= 63) {
      passIsland = { kind: 'group', id: gid };
    } else {
      itemGroupChain.push({ kind: 'opacity', key: gid });
    }
  }

  const stride = raw.stride !== undefined
    ? requirePositiveInt(raw.stride, `${label}.stride`)
    : (isTexFamily(typeof programFamilyNormalized === 'string' ? programFamilyNormalized : (programFamilyNormalized === 1 || programFamilyNormalized === 2 ? 'tex-b' : 'vec-a'))
      ? TEX_STRIDE : VEC_STRIDE);

  return Object.freeze({
    templateIndex: index,
    id: raw.id !== undefined ? raw.id : `t${index}`,
    localRect,
    primitiveKind: String(primitiveKind),
    primMode,
    subFlags: raw.subFlags !== undefined ? requireNonNegativeInt(raw.subFlags, 'subFlags') : 0,
    programFamily: programFamilyNormalized,
    blendMode,
    textureSet: Array.isArray(textureSet) ? Object.freeze(textureSet.slice()) : textureSet,
    samplerMode: raw.samplerMode,
    scissorId: raw.scissorId,
    fragVariant: raw.fragVariant !== undefined ? raw.fragVariant : raw.flags,
    single: raw.single === true,
    unbatchable: raw.unbatchable === true,
    barrier: raw.barrier,
    barrierKind: raw.barrierKind,
    liveBarrier,
    canvasBarrier,
    textPass: raw.textPass === true || raw.textPassOnly === true,
    zClass: templateZClassRaw,
    zIndex: templateZIndex,
    subOrder: raw.subOrder !== undefined ? requireFiniteNumber(raw.subOrder, `${label}.subOrder`) : index,
    localOrder: raw.localOrder !== undefined ? requireFiniteNumber(raw.localOrder, `${label}.localOrder`) : index,
    positioned,
    isOutOfFlow: raw.isOutOfFlow === true || raw.positioned === true,
    clipChainLocal: cloneClipChain(clipChainLocal),
    explicitClipSetId: raw.clipSetId !== undefined && raw.clipSetId !== null ? requireNonNegativeInt(raw.clipSetId, `${label}.clipSetId`) : null,
    renderGroupChain: Object.freeze(itemGroupChain),
    passIsland,
    opacityGroupId: raw.opacityGroupId,
    color: raw.color !== undefined ? cloneValue(raw.color) : undefined,
    opacity: raw.opacity !== undefined ? requireFiniteNumber(raw.opacity, 'opacity') : 1,
    progress: raw.progress !== undefined ? normalizeProgressValue(raw.progress) : undefined,
    defaultSlots: raw.defaultSlots && typeof raw.defaultSlots === 'object' ? cloneValue(raw.defaultSlots) : undefined,
    rectRadii: raw.radii !== undefined ? cloneValue(raw.radii) : (raw.radius !== undefined ? cloneValue(raw.radius) : undefined),
    fieldBindings: Object.freeze(fieldBindings),
    stride,
    extraItemFields: raw.extraItemFields && typeof raw.extraItemFields === 'object' ? cloneValue(raw.extraItemFields) : undefined,
  });
}

function clampRadius(v) {
  return Math.max(0, v);
}

export function packRadiiFlat(radii) {
  if (radii === undefined || radii === null) return [0, 0, 0, 0, 0, 0, 0, 0];
  if (typeof radii === 'number') {
    const r = clampRadius(requireFiniteNumber(radii, 'radii'));
    return [r, r, r, r, r, r, r, r];
  }
  if (isArrayLike(radii)) {
    if (radii.length === 8) {
      return Array.from(radii, (v, i) => clampRadius(coerceFiniteNumber(v, `radii[${i}]`)));
    }
    if (radii.length === 4) {
      const out = [];
      for (let i = 0; i < radii.length; i += 1) {
        const p = radii[i];
        if (typeof p === 'number' || typeof p === 'string') {
          const v = clampRadius(coerceFiniteNumber(p, `radii[${i}]`));
          out.push(v, v);
        } else if (isArrayLike(p) && p.length === 2) {
          out.push(
            clampRadius(coerceFiniteNumber(p[0], `radii[${i}][0]`)),
            clampRadius(coerceFiniteNumber(p[1], `radii[${i}][1]`)),
          );
        } else {
          throw new TypeError('radii corner must be a number or [rx, ry]');
        }
      }
      return out;
    }
    if (radii.length === 2 && (typeof radii[0] === 'number' || typeof radii[0] === 'string')) {
      const a = clampRadius(coerceFiniteNumber(radii[0], 'radii[0]'));
      const b = clampRadius(coerceFiniteNumber(radii[1], 'radii[1]'));
      return [a, b, a, b, a, b, a, b];
    }
  }
  throw new TypeError('Unsupported radii shape');
}



export class SceneBuilder {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createSceneBuilder: options must be an object');
    }
    this.options = options;
    this.clipInterner = options.clipInterner !== undefined
      ? options.clipInterner
      : new NumericClipInterner();
    let clipInternerOk = false;
    try {
      clipInternerOk = Boolean(this.clipInterner) && typeof this.clipInterner.internClipSet === 'function';
    } catch {
      clipInternerOk = false;
    }
    if (!clipInternerOk) {
      throw new TypeError('createSceneBuilder: options.clipInterner must provide internClipSet(clips)');
    }

    this.slotStride = options.stride !== undefined
      ? requirePositiveInt(options.stride, 'stride')
      : (options.slotStride !== undefined ? requirePositiveInt(options.slotStride, 'slotStride') : VEC_STRIDE);
    this.slotSpan = options.slotSpan !== undefined
      ? requirePositiveInt(options.slotSpan, 'slotSpan')
      : Math.max(DEFAULT_SLOT_SPAN, this.slotStride);
    if (this.slotSpan < this.slotStride) {
      throw new RangeError('createSceneBuilder: slotSpan must be >= slotStride');
    }
    this.defaultStride = this.slotStride;
    this.defaultSlotSpan = options.defaultSlotSpan !== undefined
      ? requirePositiveInt(options.defaultSlotSpan, 'defaultSlotSpan')
      : this.slotSpan;
    this.slotStrideFixed = options.uniformStride === true || options.fixedStride === true;
    this.mixedStrides = options.mixedStrides === true;
    this.firstSlotId = options.firstSlotId !== undefined ? requireNonNegativeInt(options.firstSlotId, 'firstSlotId') : 0;
    this.baseByteOffset = options.baseByteOffset !== undefined ? requireNonNegativeInt(options.baseByteOffset, 'baseByteOffset') : 0;
    this.packedBaseByteOffset = options.packedBaseByteOffset !== undefined
      ? requireNonNegativeInt(options.packedBaseByteOffset, 'packedBaseByteOffset') : 0;

    this.cullMargin = options.cullMargin !== undefined && options.cullMargin !== null
      ? validateCullMargin(options.cullMargin)
      : 0;
    this.cullToViewport = options.cull !== false && options.viewportCull !== false;
    this.progressRounds = options.progressRounds === true;
    this.originOffset = options.originByteOffset !== undefined
      ? requireNonNegativeInt(options.originByteOffset, 'originByteOffset') : VEC_OFFSETS.MAT_T;
    this.maxMergeGapBytes = options.maxMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.maxMergeGapBytes, 'maxMergeGapBytes') : DEFAULT_MAX_MERGE_GAP_BYTES;

    this.templates = new Map();
    this.components = new Map();
    this.componentOrder = []; // insertion sequence of componentIds
    this.itemsBySlot = new Map(); // slotId -> expanded item record
    this.itemOrderKeys = new Map(); // componentId -> sorted array of templateIndices (recomputed on slot/component change)
    this.poolF32 = new Float32Array(0);
    this.poolBytes = new Uint8Array(0);
    this.uploadTracker = createUploadTracker(this.slotStride, {
      slotSpan: this.slotSpan,
      maxMergeGapBytes: this.maxMergeGapBytes,
      originByteOffset: this.originOffset,
    });

    this._nextComponentSeq = 0;
    this._nextSlotId = this.firstSlotId;
    this._poolSlotCount = 0;
    this._poolCapacitySlots = 0;
    this._lastOrderIndex = null;
    this._lastIbResult = null;
    this._frameSerial = 0;
    this._needsRebuild = true;
  }

  get upload() {
    return this.uploadTracker;
  }

  get tracker() {
    return this.uploadTracker;
  }

  _strideForTemplateItem(tItem) {
    if (this.slotStrideFixed) return this.slotStride;
    if (tItem.programFamily === 'vec-a' || tItem.programFamily === 'vec-filter-a' || tItem.programFamily === 0 || tItem.programFamily === 3) {
      return VEC_STRIDE;
    }
    if (tItem.programFamily === 'tex-b' || tItem.programFamily === 'clip-text-b' || tItem.programFamily === 1 || tItem.programFamily === 2) {
      return this.mixedStrides ? TEX_STRIDE : this.slotStride;
    }
    return tItem.stride;
  }

  _maxInstanceStride() {
    let maxStride = this.slotStride;
    for (const comp of this.components.values()) {
      for (const item of comp.items) {
        const s = this._strideForTemplateItem(item.template);
        if (s > maxStride) maxStride = s;
      }
    }
    return maxStride;
  }

  _poolSpan() {
    return ceilToMultiple(Math.max(DEFAULT_SLOT_SPAN, this._maxInstanceStride(), this.slotSpan), POOL_SLOT_ALIGNMENT);
  }

  registerTemplateDrawItems(templateId, drawTemplateItems) {
    requireId(templateId, 'templateId');
    if (!Array.isArray(drawTemplateItems)) {
      throw new TypeError('registerTemplateDrawItems: drawTemplateItems must be an array');
    }
    const normalized = drawTemplateItems.map((item, i) => normalizeTemplateItem(item, i, templateId));
    const affected = [...this.components.values()].filter((comp) => comp.templateId === templateId);
    const previousTemplate = this.templates.get(templateId);
    // Preflight every affected expansion before swapping the template, so an
    // invalid re-registration leaves the previous working template untouched.
    const expansions = affected.map((comp) => this._prepareComponentItems(comp, normalized, true));
    const slotCursorBefore = this._nextSlotId;
    const poolSlotCountBefore = this._poolSlotCount;
    this.templates.set(templateId, Object.freeze(normalized));
    try {
      const slotsToAllocate = expansions.reduce(
        (total, expansion) => total + expansion.newSlotCount,
        0,
      );
      if (slotsToAllocate > 0) {
        const firstNewSlot = this._allocateSlots(slotsToAllocate);
        let cursor = firstNewSlot;
        for (const expansion of expansions) {
          for (const item of expansion.items) {
            if (item.slotId < 0) {
              item.slotId = cursor++;
              item.instanceSlot = item.slotId;
              item.poolIndex = item.slotId - this.firstSlotId;
            }
          }
        }
      }
      this._ensurePoolCapacity();
      for (const { comp, items } of expansions) this._commitComponentItems(comp, items);
    } catch (error) {
      this._nextSlotId = slotCursorBefore;
      this._poolSlotCount = poolSlotCountBefore;
      this.templates.set(templateId, previousTemplate);
      if (previousTemplate) {
        // Template contents were normalized once and pool rewrites are idempotent
        // from component slot/default state; restore the prior items.
        for (const comp of affected) this._expandComponentItems(comp, previousTemplate, true);
      }
      throw error;
    }
    this._needsRebuild = true;
    return this;
  }

  _allocateSlots(count) {
    const first = this._nextSlotId;
    this._nextSlotId += count;
    if (this._poolSlotCount < first + count - this.firstSlotId) {
      this._poolSlotCount = first + count - this.firstSlotId;
    }
    return first;
  }

  _ensurePoolCapacity() {
    const span = this._poolSpan();
    const neededSlots = this._nextSlotId - this.firstSlotId;
    if (neededSlots > this._poolCapacitySlots || this.poolF32.length === 0) {
      const nextCap = Math.max(neededSlots + 16, this._poolCapacitySlots * 2 || 64);
      const nextF32 = new Float32Array(Math.ceil((nextCap * span) / 4));
      nextF32.set(this.poolF32);
      this.poolF32 = nextF32;
      this.poolBytes = new Uint8Array(nextF32.buffer, nextF32.byteOffset, nextF32.byteLength);
      this._poolCapacitySlots = nextCap;
    }
    return span;
  }

  _prepareComponentItems(comp, templateItems, isReExpand) {
    const oldByTemplateIndex = new Map();
    if (isReExpand) {
      for (const item of comp.items) {
        oldByTemplateIndex.set(item.templateIndex, item);
      }
    }
    let newSlotCount = 0;

    const nextItems = [];
    for (let i = 0; i < templateItems.length; i += 1) {
      const tItem = templateItems[i];
      const existing = oldByTemplateIndex.get(i);
      if (!existing) newSlotCount += 1;
      const slotId = existing ? existing.slotId : -1;
      const slotStride = this._strideForTemplateItem(tItem);
      const slotSpan = ceilToMultiple(Math.max(this.slotSpan, slotStride, this.defaultSlotSpan), POOL_SLOT_ALIGNMENT);

      const item = {
        componentId: comp.componentId,
        templateId: comp.templateId,
        templateIndex: i,
        template: tItem,
        id: `${comp.componentId}::${tItem.id}`,
        slotId,
        instanceSlot: slotId,
        poolIndex: slotId - this.firstSlotId,
        stride: slotStride,
        slotSpan,
        visible: true,
        rect: [0, 0, 0, 0],
        localRect: tItem.localRect,
        progressWidths: new Map(),
        slotByteOffsets: new Map(),
        dirtyOffsetByteLength: new Map(),
        slotValues: new Map(),
        clipChainScreen: null,
        clipSetId: 0,
      };

      // Initialize binding slot defaults and component initialSlots.
      for (const binding of tItem.fieldBindings) {
        if (!item.slotValues.has(binding.slotName) || !valuesEqual(item.slotValues.get(binding.slotName), undefined)) {
          const initial = this._initialSlotValue(comp, binding);
          item.slotValues.set(binding.slotName, initial);
        }
      }
      // Also copy any component slot that is referenced by this template's bindings.
      for (const [k, v] of comp.slots) {
        for (const binding of tItem.fieldBindings) {
          if (binding.slotName === k) item.slotValues.set(k, v);
        }
      }

      // Validate binding defaults/current values before any pool byte is written.
      for (const binding of tItem.fieldBindings) {
        this._computeBindingBytes(binding, item.slotValues.get(binding.slotName), item);
      }
      nextItems.push(item);
    }

    return { comp, items: nextItems, newSlotCount };
  }

  _commitComponentItems(comp, items) {
    const liveSlotIds = new Set(items.map((item) => item.slotId));
    for (const item of comp.items) {
      if (!liveSlotIds.has(item.slotId)) this.itemsBySlot.delete(item.slotId);
    }
    for (const item of items) {
      this._writeStaticInstanceFields(item, comp);
      this.itemsBySlot.set(item.slotId, item);
      item._poolSpanAllocated = this._poolSpan();
      item._initialMarked = false;
    }
    comp.firstSlot = items.length > 0 ? items[0].slotId : comp.firstSlot;
    comp.items = items;
    this._needsRebuild = true;
  }

  _expandComponentItems(comp, templateItems, isReExpand) {
    const prepared = this._prepareComponentItems(comp, templateItems, isReExpand);
    if (!isReExpand) {
      const first = this._nextSlotId;
      let cursor = first;
      for (const item of prepared.items) {
        if (item.slotId < 0) item.slotId = cursor++;
        item.instanceSlot = item.slotId;
        item.poolIndex = item.slotId - this.firstSlotId;
      }
      this._allocateSlots(prepared.items.length);
      comp.firstSlot = first;
    }
    this._ensurePoolCapacity();
    this._commitComponentItems(comp, prepared.items);
  }

  _initialSlotValue(comp, binding) {
    if (comp.initialSlots && Object.prototype.hasOwnProperty.call(comp.initialSlots, binding.slotName)) {
      return cloneValue(comp.initialSlots[binding.slotName]);
    }
    if (comp.slots && comp.slots.has(binding.slotName)) {
      return cloneValue(comp.slots.get(binding.slotName));
    }
    if (binding.defaultValue !== undefined) return cloneValue(binding.defaultValue);
    switch (binding.kind) {
      case 'color':
        return [1, 1, 1, 1];
      case 'progressWidth':
        return undefined;
      case 'visibility':
        return true;
      case 'textWidth':
        return binding.trackWidth !== undefined ? binding.trackWidth : 0;
      case 'rect':
        return null;
      case 'gradientRow':
        return 0;
      case 'opacity':
        return 1;
      default:
        return undefined;
    }
  }

  _writeStaticInstanceFields(item, compOfItem) {
    const t = item.template;
    const span = this._poolSpan();
    const f32 = this.poolF32;
    if (t.barrier) return;

    const slotIdxInSpan = item.slotId - this.firstSlotId;
    const baseByte = slotIdxInSpan * span;
    // Use direct offset writes into poolF32 (stride = span for fixed-pool storage).
    const writeAt = (byteOffset, values) => {
      const start = (slotIdxInSpan * span + byteOffset) / 4;
      for (let i = 0; i < values.length; i += 1) this.poolF32[start + i] = values[i];
    };

    const isTex = isTexFamily(typeof t.programFamily === 'string'
      ? t.programFamily
      : (t.programFamily === 1 || t.programFamily === 2 ? 'tex-b' : 'vec-a'));

    // Local rect edges.
    const lx0 = t.localRect[0];
    const ly0 = t.localRect[1];
    const lx1 = t.localRect[0] + t.localRect[2];
    const ly1 = t.localRect[1] + t.localRect[3];
    writeAt(0, [lx0, ly0, lx1, ly1]);

    if (!isTex) {
      writeAt(VEC_OFFSETS.MAT_LINEAR, [1, 0, 0, 1]);
      writeAt(VEC_OFFSETS.OPACITY, t.opacity);
      writeAt(VEC_OFFSETS.PRIM_PARAM, t.primMode + t.subFlags * 256);
      const color = t.color !== undefined ? normalizeColorValue(t.color) : [1, 1, 1, 1];
      writeAt(VEC_OFFSETS.COLOR, color);
      if (t.rectRadii !== undefined) {
        const flat = packRadiiFlat(t.rectRadii);
        writeAt(VEC_OFFSETS.R01, flat.slice(0, 4));
        writeAt(VEC_OFFSETS.R23, flat.slice(4, 8));
      }
    } else {
      writeAt(TEX_OFFSETS.MAT_LINEAR, [1, 0, 0, 1]);
      writeAt(TEX_OFFSETS.OPACITY, t.opacity);
      writeAt(TEX_OFFSETS.PARAM + 0, 0);
    }

    // Apply binding defaults into instance bytes without marking dirty during registration.
    for (const binding of t.fieldBindings) {
      const value = item.slotValues.get(binding.slotName);
      const bytes = this._computeBindingBytes(binding, value, item);
      this._applyBindingBytesDirect(item.slotId - this.firstSlotId, span, bytes);
    }
    // Write component origin translation into C_x/C_y for initial state.
    this._writeOriginDirect(item, baseByte, isTex, compOfItem);
  }

  _applyBindingBytesDirect(slotIndexInSpan, slotSpan, patches) {
    if (!this.poolBytes || this.poolBytes.length === 0 || patches.length === 0) return;
    const bytesView = this.poolBytes;
    const slotBaseByte = slotIndexInSpan * slotSpan;
    for (const p of patches) {
      if (p.byteOffset === null || p.byteLength <= 0) continue;
      bytesView.set(p.bytes.subarray(0, p.byteLength), slotBaseByte + p.byteOffset);
    }
  }

  addComponent(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('addComponent: expected descriptor object');
    }
    const componentId = requireId(descriptor.componentId, 'componentId');
    if (this.components.has(componentId)) {
      throw new RangeError(`addComponent: duplicate componentId ${String(componentId)}`);
    }
    const templateId = requireId(descriptor.templateId, 'templateId');
    if (!this.templates.has(templateId)) {
      throw new Error(`addComponent: template ${String(templateId)} is not registered`);
    }
    const templateItems = this.templates.get(templateId);
    const originX = descriptor.originX !== undefined
      ? requireFiniteNumber(descriptor.originX, 'originX')
      : (descriptor.x !== undefined ? requireFiniteNumber(descriptor.x, 'x') : 0);
    const originY = descriptor.originY !== undefined
      ? requireFiniteNumber(descriptor.originY, 'originY')
      : (descriptor.y !== undefined ? requireFiniteNumber(descriptor.y, 'y') : 0);
    const zIndex = descriptor.zIndex !== undefined && descriptor.zIndex !== null
      ? requireFiniteNumber(descriptor.zIndex, 'zIndex')
      : 0;

    const parentClipChain = descriptor.parentClipChain !== undefined && descriptor.parentClipChain !== null
      ? cloneClipChain(descriptor.parentClipChain)
      : null;

    const firstSlot = this._nextSlotId;
    const comp = {
      componentId,
      templateId,
      seq: this._nextComponentSeq,
      originX,
      originY,
      parentClipChain,
      renderGroupChain: descriptor.renderGroupChain !== undefined && descriptor.renderGroupChain !== null
        ? Object.freeze(Array.isArray(descriptor.renderGroupChain)
          ? descriptor.renderGroupChain.slice()
          : [descriptor.renderGroupChain])
        : Object.freeze([]),
      zIndex,
      visible: descriptor.visible === undefined ? true : Boolean(descriptor.visible),
      opacity: descriptor.opacity !== undefined ? requireFiniteNumber(descriptor.opacity, 'opacity') : 1,
      initialSlots: descriptor.slots && typeof descriptor.slots === 'object' ? descriptor.slots : null,
      slots: new Map(),
      firstSlot,
      items: [],
      dirtyOrigin: false,
      dirtyVisibility: true,
      dirtyClip: true,
      _originWrittenOnce: true,
      _lastOriginX: originX,
      _lastOriginY: originY,
      zClass: descriptor.zClass,
    };
    if (descriptor.initialSlots && typeof descriptor.initialSlots === 'object') {
      for (const k of Object.keys(descriptor.initialSlots)) {
        comp.slots.set(k, cloneValue(descriptor.initialSlots[k]));
      }
    }
    if (descriptor.slots && typeof descriptor.slots === 'object') {
      for (const k of Object.keys(descriptor.slots)) {
        comp.slots.set(k, cloneValue(descriptor.slots[k]));
      }
    }

    // Expand (which validates every bound slot value) before publishing the
    // component, so a rejected descriptor leaves no half-registered state.
    const slotCursorBefore = this._nextSlotId;
    const poolSlotCountBefore = this._poolSlotCount;
    try {
      this._expandComponentItems(comp, templateItems, false);
    } catch (error) {
      for (const item of comp.items) this.itemsBySlot.delete(item.slotId);
      this._nextSlotId = slotCursorBefore;
      this._poolSlotCount = poolSlotCountBefore;
      comp.items = [];
      throw error;
    }
    this._nextComponentSeq += 1;
    this.components.set(componentId, comp);
    this.componentOrder.push(componentId);
    this._markComponentStaticInitial(comp);

    return this.getComponentInfo(componentId);
  }

  _markComponentStaticInitial(comp) {
    const span = this._poolSpan();
    for (const item of comp.items) {
      this.itemsBySlot.set(item.slotId, item);
      // Initial upload of static bytes happens via explicit markInitialUpload if caller wants,
      // or commitFrame's initial frame when option initialUploadOnFirstCommit is enabled.
      item._poolSpanAllocated = span;
      item._initialMarked = false;
    }
  }

  getComponentInfo(componentId) {
    const comp = this.components.get(componentId);
    if (!comp) return null;
    return {
      componentId: comp.componentId,
      templateId: comp.templateId,
      originX: comp.originX,
      originY: comp.originY,
      zIndex: comp.zIndex,
      visible: comp.visible,
      firstSlot: comp.firstSlot,
      slotCount: comp.items.length,
      instanceSlots: comp.items.map((it) => it.slotId),
      items: comp.items,
    };
  }

  getComponent(componentId) {
    return this.getComponentInfo(componentId);
  }

  getInstanceSlot(componentId, itemSelector) {
    const comp = this.components.get(componentId);
    if (!comp) throw new Error(`getInstanceSlot: unknown componentId ${String(componentId)}`);
    if (itemSelector === undefined) return comp.firstSlot;
    if (typeof itemSelector === 'number') {
      if (!Number.isInteger(itemSelector) || itemSelector < 0 || itemSelector >= comp.items.length) {
        throw new RangeError(`getInstanceSlot: templateIndex ${itemSelector} out of range`);
      }
      return comp.items[itemSelector].slotId;
    }
    const item = comp.items.find((it) => it.template.id === itemSelector || it.id === itemSelector);
    if (!item) throw new Error(`getInstanceSlot: no template item ${String(itemSelector)} in component ${String(componentId)}`);
    return item.slotId;
  }

  updateComponent(componentId, patch) {
    if (!patch || typeof patch !== 'object') throw new TypeError('updateComponent: patch must be an object');
    const comp = this.components.get(componentId);
    if (!comp) throw new RangeError(`updateComponent: unknown componentId ${String(componentId)}`);
    // Validate the whole patch (including every bound slot) before applying
    // any field, so an invalid patch is atomic.
    let nextOriginX = comp.originX;
    let nextOriginY = comp.originY;
    let originChanged = false;
    if (patch.originX !== undefined || patch.originY !== undefined || patch.x !== undefined || patch.y !== undefined
      || (isArrayLike(patch.origin) && patch.origin.length >= 2)) {
      nextOriginX = patch.originX !== undefined ? requireFiniteNumber(patch.originX, 'originX')
        : (patch.x !== undefined ? requireFiniteNumber(patch.x, 'x')
          : (isArrayLike(patch.origin) ? requireFiniteNumber(Number(patch.origin[0]), 'origin[0]') : comp.originX));
      nextOriginY = patch.originY !== undefined ? requireFiniteNumber(patch.originY, 'originY')
        : (patch.y !== undefined ? requireFiniteNumber(patch.y, 'y')
          : (isArrayLike(patch.origin) ? requireFiniteNumber(Number(patch.origin[1]), 'origin[1]') : comp.originY));
      originChanged = nextOriginX !== comp.originX || nextOriginY !== comp.originY;
    }
    const nextZIndex = patch.zIndex !== undefined ? requireFiniteNumber(patch.zIndex, 'zIndex') : comp.zIndex;
    const nextVisible = patch.visible !== undefined ? Boolean(patch.visible) : comp.visible;
    const nextOpacity = patch.opacity !== undefined ? requireFiniteNumber(patch.opacity, 'opacity') : comp.opacity;
    const nextParentClipChain = patch.parentClipChain !== undefined
      ? (patch.parentClipChain ? cloneClipChain(patch.parentClipChain) : null)
      : comp.parentClipChain;
    const slotPatches = [];
    if (patch.slots && typeof patch.slots === 'object') {
      for (const k of Object.keys(patch.slots)) {
        const value = cloneValue(patch.slots[k]);
        for (const item of comp.items) {
          for (const binding of item.template.fieldBindings) {
            if (binding.slotName === k) this._computeBindingBytes(binding, value, item);
          }
        }
        slotPatches.push([k, value]);
      }
    }
    let nextRenderGroupChain = comp.renderGroupChain;
    if (patch.renderGroupChain !== undefined) {
      if (patch.renderGroupChain && !isArrayLike(patch.renderGroupChain)) {
        throw new TypeError('updateComponent.renderGroupChain: expected array');
      }
      nextRenderGroupChain = patch.renderGroupChain
        ? Object.freeze(Array.from(patch.renderGroupChain))
        : Object.freeze([]);
    }
    if (originChanged) {
      comp.originX = nextOriginX;
      comp.originY = nextOriginY;
      comp.dirtyOrigin = true;
      comp.dirtyClip = true;
    }
    if (nextZIndex !== comp.zIndex) comp.zIndex = nextZIndex;
    if (nextVisible !== comp.visible) {
      comp.visible = nextVisible;
      comp.dirtyVisibility = true;
    }
    if (nextOpacity !== comp.opacity) {
      comp.opacity = nextOpacity;
      this._markComponentOpacity(comp);
    }
    if (patch.parentClipChain !== undefined) {
      comp.parentClipChain = nextParentClipChain;
      comp.dirtyClip = true;
    }
    if (patch.renderGroupChain !== undefined) {
      comp.renderGroupChain = nextRenderGroupChain;
    }
    for (const [k, value] of slotPatches) this.updateSlot(componentId, k, value);
    this._needsRebuild = true;
    return true;
  }

  setComponentVisible(componentId, visible) {
    return this.updateComponent(componentId, { visible: Boolean(visible) });
  }

  setOrigin(componentId, originX, originY) {
    return this.updateComponent(componentId, { originX, originY });
  }

  markOriginDirty(componentIdOrSlot) {
    if (this.components.has(componentIdOrSlot)) {
      const comp = this.components.get(componentIdOrSlot);
      this._syncOriginField(comp);
      for (const item of comp.items) {
        if (item.template.barrier) continue;
        const matOff = this._originByteOffsetForItem(item);
        this.uploadTracker.markInstanceFieldDirty(item.slotId - this.firstSlotId, matOff, 8);
      }
      return;
    }
    const slotIndex = this._resolveSlotIndex(componentIdOrSlot);
    const item = [...this.itemsBySlot.values()].find((it) => it.slotId - this.firstSlotId === slotIndex);
    if (item) {
      const comp = this.components.get(item.componentId);
      if (comp) this._syncOriginField(comp);
      this.uploadTracker.markInstanceFieldDirty(slotIndex, this._originByteOffsetForItem(item), 8);
      return;
    }
    if (this._poolSlotCount === 0 || slotIndex < 0 || slotIndex >= this._poolSlotCount) {
      throw new RangeError(`markOriginDirty: unknown slot ${String(componentIdOrSlot)}`);
    }
    this.uploadTracker.markOriginDirty(slotIndex);
  }

  _originByteOffsetForItem(item) {
    const family = typeof item.template.programFamily === 'string'
      ? item.template.programFamily
      : (item.template.programFamily === 1 || item.template.programFamily === 2 ? 'tex-b' : 'vec-a');
    return isTexFamily(family) ? TEX_OFFSETS.MAT_T_OP : VEC_OFFSETS.MAT_T;
  }

  _resolveSlotIndex(slotOrSlotId) {
    const slotId = requireNonNegativeInt(slotOrSlotId, 'instanceSlot');
    if (this.itemsBySlot.has(slotId)) return slotId - this.firstSlotId;
    return slotId;
  }

  updateSlot(componentId, slotName, value) {
    requireId(componentId, 'componentId');
    requireId(slotName, 'slotName');
    const comp = this.components.get(componentId);
    if (!comp) throw new RangeError(`updateSlot: unknown componentId ${String(componentId)}`);

    const prev = comp.slots.get(slotName);
    const normalizedInput = cloneValue(value);
    if (comp.slots.has(slotName) && valuesEqual(prev, normalizedInput)) {
      return { changed: false, slotName, value: normalizedInput, dirtyCount: 0 };
    }

    // Compute every bound patch first; only publish the new slot value once
    // all bindings accept it, so an invalid value cannot poison later frames.
    const planned = [];
    for (const item of comp.items) {
      const matching = item.template.fieldBindings.filter((b) => b.slotName === slotName);
      for (const binding of matching) {
        planned.push({ item, patches: this._computeBindingBytes(binding, normalizedInput, item) });
      }
    }
    comp.slots.set(slotName, normalizedInput);

    const span = this._poolSpan();
    let dirtyCount = 0;
    for (const item of comp.items) item.slotValues.set(slotName, normalizedInput);
    for (const { item, patches } of planned) {
      const slotIndexInSpan = item.slotId - this.firstSlotId;
      const currentBytes = this.poolBytes;
      for (const patch of patches) {
        if (patch.byteOffset !== null && patch.byteLength > 0) {
          const curSlice = currentBytes.subarray(slotIndexInSpan * span + patch.byteOffset, slotIndexInSpan * span + patch.byteOffset + patch.byteLength);
          let differs = curSlice.length !== patch.byteLength;
          for (let i = 0; i < patch.byteLength && !differs; i += 1) {
            if (curSlice[i] !== patch.bytes[i]) differs = true;
          }
          if (differs) {
            currentBytes.set(patch.bytes.subarray(0, patch.byteLength), slotIndexInSpan * span + patch.byteOffset);
            this.uploadTracker.markInstanceFieldDirty(slotIndexInSpan, patch.byteOffset, patch.byteLength);
            dirtyCount += 1;
          }
        }
      }
    }
    this._needsRebuild = true;
    return { changed: true, slotName, value: normalizedInput, dirtyCount };
  }

  _computeBindingBytes(binding, value, item) {
    const patches = [];
    const makeF32Bytes = (values) => {
      const buf = new ArrayBuffer(values.length * 4);
      const f = new Float32Array(buf);
      for (let i = 0; i < values.length; i += 1) f[i] = values[i];
      return new Uint8Array(buf);
    };
    const makeU16Bytes = (v) => {
      const buf = new ArrayBuffer(2);
      new Uint16Array(buf)[0] = v ? 1 : 0;
      return new Uint8Array(buf);
    };

    const kind = binding.kind;
    if (kind !== 'progressWidth' && (value === undefined || value === null)) return patches;
    if (kind === 'color') {
      const rgba = normalizeColorValue(value);
      if (binding.fieldByteOffset !== null) {
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: 16, bytes: makeF32Bytes(rgba) });
      }
      if (binding.clipByteOffset !== null) {
        patches.push({ byteOffset: binding.clipByteOffset, byteLength: binding.clipByteLength, bytes: makeF32Bytes(new Array(binding.clipByteLength / 4).fill(rgba[3])) });
      }
      return patches;
    }
    if (kind === 'progressWidth') {
      const resolved = resolveProgressBindingValue(binding, value);
      let progress;
      let width;
      let scalar;
      if (resolved === null) {
        progress = 1;
        width = item.localRect ? item.localRect[2] : 0;
        scalar = width;
      } else {
        progress = normalizeProgressValue(resolved, `slot ${binding.slotName}`);
        if (binding.valueScale !== 1 || binding.valueOffset !== 0) progress = progress * binding.valueScale + binding.valueOffset;
        const trackWidth = binding.trackWidth !== undefined
          ? binding.trackWidth
          : (item.localRect ? item.localRect[2] : 0);
        width = trackWidth * progress;
        if (binding.round || this.progressRounds) width = Math.round(width);
        if (width < binding.minWidth) width = binding.minWidth;
        scalar = binding.valueScale !== 1 || binding.valueOffset !== 0 ? progress * binding.valueScale + binding.valueOffset : width;
      }
      const x0 = item.localRect ? item.localRect[0] : 0;
      const y0 = item.localRect ? item.localRect[1] : 0;
      const h = item.localRect ? item.localRect[3] : 0;
      const x1 = x0 + width;
      if (binding.fieldByteOffset !== null) {
        const base = binding.fieldByteOffset;
        if (binding.scaleX) {
          patches.push({ byteOffset: VEC_OFFSETS.MAT_LINEAR, byteLength: 4, bytes: makeF32Bytes([progress]) });
        } else if (binding.byteLength >= 16 && base === (isTexFamily(String(item.template.programFamily)) ? TEX_OFFSETS.RECT : VEC_OFFSETS.RECT)) {
          patches.push({ byteOffset: base, byteLength: 16, bytes: makeF32Bytes([x0, y0, x1, y0 + h]) });
        } else {
          const isRectRightEdge = base === VEC_OFFSETS.RECT + 8 || base === TEX_OFFSETS.RECT + 8;
          if (isRectRightEdge) {
            patches.push({ byteOffset: base, byteLength: 4, bytes: makeF32Bytes([x1]) });
          } else if (base === 0 && binding.byteLength === 4) {
            // Binding points at V_RECT base with default byteLength: upload the whole 16B V_RECT once.
            patches.push({ byteOffset: base, byteLength: 16, bytes: makeF32Bytes([x0, y0, x1, y0 + h]) });
          } else {
            patches.push({ byteOffset: base, byteLength: binding.byteLength, bytes: makeF32Bytes([scalar]) });
          }
        }
      }
      if (binding.clipByteOffset !== null) {
        patches.push({ byteOffset: binding.clipByteOffset, byteLength: 4, bytes: makeF32Bytes([width]) });
      }
      return patches;
    }
    if (kind === 'textWidth') {
      let width = typeof value === 'number' ? requireFiniteNumber(value, `slot ${binding.slotName}`) : 0;
      if (binding.valueScale !== 1) width *= binding.valueScale;
      if (binding.round || this.progressRounds) width = Math.round(width);
      const x0 = item.localRect ? item.localRect[0] : 0;
      if (binding.fieldByteOffset !== null) {
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: 4, bytes: makeF32Bytes([x0 + width]) });
      }
      if (binding.clipByteOffset !== null) {
        patches.push({ byteOffset: binding.clipByteOffset, byteLength: 4, bytes: makeF32Bytes([width]) });
      }
      return patches;
    }
    if (kind === 'rect') {
      const edges = readRectEdges(value, `slot ${binding.slotName}`);
      if (binding.fieldByteOffset !== null) {
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: 16, bytes: makeF32Bytes(edges) });
      }
      return patches;
    }
    if (kind === 'gradientRow') {
      const row = requireNonNegativeInt(Number(value), `slot ${binding.slotName}`);
      if (binding.fieldByteOffset !== null) {
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: binding.byteLength, bytes: makeF32Bytes([row]) });
      }
      return patches;
    }
    if (kind === 'opacity') {
      const alpha = Math.max(0, requireFiniteNumber(Number(value), `slot ${binding.slotName}`));
      if (binding.fieldByteOffset !== null) {
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: binding.byteLength, bytes: makeF32Bytes([alpha]) });
      }
      return patches;
    }
    if (kind === 'visibility') {
      if (binding.fieldByteOffset !== null) {
        const vis = normalizeVisibilityValue(value);
        patches.push({ byteOffset: binding.fieldByteOffset, byteLength: binding.byteLength, bytes: makeF32Bytes([vis ? 1 : 0]) });
      }
      return patches;
    }
    return patches;
  }

  _markComponentOpacity(comp) {
    const span = this._poolSpan();
    for (const item of comp.items) {
      if (item.template.barrier) continue;
      const t = item.template;
      const off = isTexFamily(typeof t.programFamily === 'string' ? t.programFamily : 'vec-a')
        ? TEX_OFFSETS.OPACITY
        : VEC_OFFSETS.OPACITY;
      const patch = { byteOffset: off, byteLength: 4, bytes: (() => {
        const b = new ArrayBuffer(4);
        new Float32Array(b)[0] = comp.opacity * t.opacity;
        return new Uint8Array(b);
      })() };
      this._applyBindingBytesDirect(item.slotId - this.firstSlotId, span, [patch]);
      this.uploadTracker.markInstanceFieldDirty(item.slotId - this.firstSlotId, off, 4);
    }
  }

  _writeOriginDirect(item, baseByte, isTex, compOfItem) {
    const comp = compOfItem || this.components.get(item.componentId);
    const matOff = isTex ? TEX_OFFSETS.MAT_T_OP : VEC_OFFSETS.MAT_T;
    const start = (baseByte + matOff) / 4;
    this.poolF32[start] = comp.originX;
    this.poolF32[start + 1] = comp.originY;
  }

  _syncOriginField(comp) {
    const dx = comp.originX;
    const dy = comp.originY;
    const span = this._poolSpan();
    for (const item of comp.items) {
      if (item.template.barrier) continue;
      const t = item.template;
      const isTex = isTexFamily(typeof t.programFamily === 'string' ? t.programFamily : (t.programFamily === 1 || t.programFamily === 2 ? 'tex-b' : 'vec-a'));
      const matOff = isTex ? TEX_OFFSETS.MAT_T_OP : VEC_OFFSETS.MAT_T;
      // Default world is identity: C_x = originX, C_y = originY (matches shader q = A*p + C).
      const bytes = new ArrayBuffer(8);
      const f = new Float32Array(bytes);
      f[0] = dx;
      f[1] = dy;
      const u8 = new Uint8Array(bytes);
      this._applyBindingBytesDirect(item.slotId - this.firstSlotId, span, [{ byteOffset: matOff, byteLength: 8, bytes: u8 }]);
    }
    if (comp.dirtyOrigin) {
      for (const item of comp.items) {
        if (item.template.barrier) continue;
        const t = item.template;
        const isTex = isTexFamily(typeof t.programFamily === 'string' ? t.programFamily : (t.programFamily === 1 || t.programFamily === 2 ? 'tex-b' : 'vec-a'));
        const matOff = isTex ? TEX_OFFSETS.MAT_T_OP : VEC_OFFSETS.MAT_T;
        if (!comp._originWrittenOnce) {
          this.uploadTracker.markInstanceFieldDirty(item.slotId - this.firstSlotId, matOff, 8);
        } else if (comp._lastOriginX !== dx || comp._lastOriginY !== dy) {
          this.uploadTracker.markInstanceFieldDirty(item.slotId - this.firstSlotId, matOff, 8);
        }
      }
      comp._originWrittenOnce = true;
      comp._lastOriginX = dx;
      comp._lastOriginY = dy;
      comp.dirtyOrigin = false;
    }
  }

  _translateClipEntry(entry, dx, dy) {
    if (!entry || typeof entry !== 'object') return entry;
    const copy = { ...entry };
    if (entry.rect !== undefined || entry.geometry !== undefined) {
      const rectRaw = entry.rect !== undefined ? entry.rect : entry.geometry;
      if (isArrayLike(rectRaw)) {
        copy.rect = [
          Number(rectRaw[0]) + dx,
          Number(rectRaw[1]) + dy,
          Number(rectRaw[2]),
          Number(rectRaw[3]),
        ];
        if (entry.geometry !== undefined && entry.rect === undefined) delete copy.geometry;
      } else if (rectRaw && typeof rectRaw === 'object') {
        const rc = { ...rectRaw };
        if (rc.x0 !== undefined) {
          copy.rect = {
            x0: Number(rc.x0) + dx,
            y0: Number(rc.y0) + dy,
            x1: Number(rc.x1) + dx,
            y1: Number(rc.y1) + dy,
          };
        } else {
          rc.x = Number(rc.x !== undefined ? rc.x : (rc.left !== undefined ? rc.left : 0)) + dx;
          rc.y = Number(rc.y !== undefined ? rc.y : (rc.top !== undefined ? rc.top : 0)) + dy;
          delete rc.left;
          delete rc.top;
          copy.rect = rc;
        }
        if (entry.geometry !== undefined && entry.rect === undefined) delete copy.geometry;
      }
    }
    // world translation e/f compose with component translation as world' = T(origin) * world:
    // e' = a*dx + c*dy + e, f' = b*dx + d*dy + f. Here dx/dy is origin offset so world maps local->screen.
    if (entry.world !== undefined && entry.world !== null && (dx !== 0 || dy !== 0)) {
      const w = entry.world;
      if (isArrayLike(w) && w.length >= 6) {
        copy.world = [
          Number(w[0]), Number(w[1]), Number(w[2]), Number(w[3]),
          Number(w[0]) * dx + Number(w[2]) * dy + Number(w[4]),
          Number(w[1]) * dx + Number(w[3]) * dy + Number(w[5]),
        ];
      }
    }
    return copy;
  }

  _combineClips(comp, tItem, item) {
    const parent = comp.parentClipChain;
    const local = tItem.clipChainLocal;
    const chain = [];
    if (parent) {
      for (const entry of parent) {
        // Parent clip chain is already in screen/parent coordinates unless marked localToComponent.
        if (entry && entry.localToComponent === true) chain.push(this._translateClipEntry(entry, comp.originX, comp.originY));
        else chain.push(entry);
      }
    }
    if (local) {
      // Local clip chain is in template-local coordinates -> translate by component origin.
      for (const entry of local) {
        chain.push(this._translateClipEntry(entry, comp.originX, comp.originY));
      }
    }
    item.clipChainScreen = chain;
    if (tItem.explicitClipSetId !== null) {
      item.clipSetId = tItem.explicitClipSetId;
    } else if (chain.length > 0) {
      item.clipSetId = this.clipInterner.internClipSet(chain);
    } else {
      item.clipSetId = 0;
    }
    comp.dirtyClip = false;
  }

  _effectiveItemVisible(comp, item) {
    if (!comp.visible) return false;
    const t = item.template;
    if (comp.opacity <= 0 || t.opacity <= 0) return false;
    for (const binding of t.fieldBindings) {
      const val = item.slotValues.get(binding.slotName);
      if (val === undefined) continue;
      if (binding.kind === 'visibility') {
        if (!normalizeVisibilityValue(val)) return false;
      } else if (binding.kind === 'color') {
        if (binding.alphaControlsVisibility !== false && normalizeColorAlpha(val) === 0) return false;
      } else if (binding.kind === 'opacity') {
        if (Number(val) === 0) return false;
      }
    }
    return true;
  }

  _componentSortZ(comp) {
    return comp.zIndex || 0;
  }

  _buildPlanItem(comp, item, compOrder, localOrder, positioned) {
    const t = item.template;
    const x = comp.originX + t.localRect[0];
    const y = comp.originY + t.localRect[1];
    const w = t.localRect[2];
    const h = t.localRect[3];
    let effectiveWidth = w;
    let progressValue;
    for (const binding of t.fieldBindings) {
      if (binding.kind !== 'progressWidth') continue;
      const rawProgress = resolveProgressBindingValue(binding, item.slotValues.get(binding.slotName));
      if (rawProgress === null) continue;
      let p = normalizeProgressValue(rawProgress, `slot ${binding.slotName}`);
      if (binding.valueScale !== 1 || binding.valueOffset !== 0) p = p * binding.valueScale + binding.valueOffset;
      const trackWidth = binding.trackWidth !== undefined ? binding.trackWidth : w;
      let pw = trackWidth * p;
      if (binding.round || this.progressRounds) pw = Math.round(pw);
      if (pw < binding.minWidth) pw = binding.minWidth;
      effectiveWidth = pw;
      progressValue = p;
    }
    item.rect = Object.freeze([x, y, effectiveWidth, h]);
    item.visible = this._effectiveItemVisible(comp, item);

    const itemOut = {
      id: item.id,
      slotId: item.slotId,
      instanceSlot: item.slotId,
      componentId: comp.componentId,
      templateId: comp.templateId,
      templateIndex: t.templateIndex,
      orderPath: [compOrder, localOrder],
      positioned,
      subOrder: t.subOrder,
      zIndex: this._itemZIndex(comp, t),
      zClass: t.zClass,
      primitiveKind: t.primitiveKind,
      primMode: t.primMode,
      programFamily: t.programFamily,
      blendMode: t.blendMode,
      textureSet: t.textureSet,
      clipSetId: item.clipSetId,
      rect: item.rect,
      width: effectiveWidth,
      localRect: t.localRect,
      originX: comp.originX,
      originY: comp.originY,
      visible: item.visible,
      stride: item.stride,
    };
    if (t.samplerMode !== undefined) itemOut.samplerMode = t.samplerMode;
    if (t.scissorId !== undefined) itemOut.scissorId = t.scissorId;
    if (t.fragVariant !== undefined) itemOut.fragVariant = t.fragVariant;
    if (t.single) itemOut.single = true;
    if (t.unbatchable) itemOut.unbatchable = true;
    if (t.barrier !== undefined) itemOut.barrier = t.barrier;
    if (t.barrierKind !== undefined) itemOut.barrierKind = t.barrierKind;
    if (t.liveBarrier !== undefined) itemOut.liveBarrier = t.liveBarrier;
    if (t.canvasBarrier !== undefined) itemOut.canvasBarrier = t.canvasBarrier;
    if (t.textPass) itemOut.textPass = true;

    if (comp.renderGroupChain.length > 0) {
      itemOut.renderGroupChain = comp.renderGroupChain;
    } else if (t.renderGroupChain.length > 0) {
      itemOut.renderGroupChain = t.renderGroupChain;
    }
    if (t.passIsland !== null && t.passIsland !== undefined) itemOut.passIsland = t.passIsland;
    if (t.opacityGroupId !== undefined && itemOut.passIsland === undefined) {
      itemOut.passIsland = typeof t.opacityGroupId === 'number' && t.opacityGroupId >= 1
        ? { kind: 'group', id: t.opacityGroupId }
        : undefined;
    }
    if (t.extraItemFields) {
      if (Object.prototype.hasOwnProperty.call(t.extraItemFields, 'positioned')
        && typeof t.extraItemFields.positioned !== 'boolean') {
        throw new TypeError(`plan item ${String(item.id)}.positioned: expected boolean, got ${typeof t.extraItemFields.positioned}`);
      }
      Object.assign(itemOut, t.extraItemFields);
      // Validate the resolved merge through the shared order.mjs mirror.
      // Precedence is taken from the override stack, not the emitted fields:
      // the builder-emitted zIndex (derived, default 0) must never mask an
      // injected bogus zClass, while a finite template zIndex (or a finite
      // extraItemFields zIndex) makes a bogus zClass inert exactly as
      // normalizeZInfo would, and an extra zIndex of null re-exposes it.
      // On the anchored path an invalid merge therefore fails closed here
      // instead of being neutralized away in commitFrame.
      const extraHas = (key) => Object.prototype.hasOwnProperty.call(t.extraItemFields, key);
      validateZFields(
        extraHas('zIndex') ? itemOut.zIndex : t.zIndex,
        extraHas('zClass') ? itemOut.zClass : t.zClass,
        `plan item ${String(item.id)}`,
      );
    }
    if (progressValue !== undefined) itemOut.progress = progressValue;
    return itemOut;
  }

  _itemZIndex(comp, t) {
    // Derived from the same spelling sets validateZFields accepts; the
    // component's zIndex already orders compOrder at depth 0.
    return zIndexFromZClass(t.zIndex, t.zClass);
  }

  commitFrame(viewportRect, options = {}) {
    if (viewportRect && typeof viewportRect === 'object' && !isArrayLike(viewportRect)
      && viewportRect.viewport !== undefined && arguments.length < 2) {
      options = viewportRect;
      viewportRect = options.viewport;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const doCull = opts.cull !== undefined ? Boolean(opts.cull) : this.cullToViewport;
    const cullMargin = opts.cullMargin !== undefined ? opts.cullMargin : this.cullMargin;
    let viewport = null;
    if (viewportRect !== undefined && viewportRect !== null) {
      viewport = normalizeViewport(viewportRect, 'commitFrame.viewportRect');
    } else if (opts.viewport !== undefined && opts.viewport !== null) {
      viewport = normalizeViewport(opts.viewport, 'commitFrame.viewport');
    }

    this._ensurePoolCapacity();
    const span = this._poolSpan();
    this._frameSerial += 1;

    // Sort components by (zIndex, insertion seq) -> stable component order.
    const sortedComps = Array.from(this.components.values());
    sortedComps.sort((a, b) => (this._componentSortZ(a) - this._componentSortZ(b)) || (a.seq - b.seq));

    const candidateItems = [];

    for (let compOrder = 0; compOrder < sortedComps.length; compOrder += 1) {
      const comp = sortedComps[compOrder];
      // Sync origin C_x/C_y bytes for all items of this component (marks dirty only when changed).
      this._syncOriginField(comp);

      if (comp.dirtyClip || comp._lastClipOriginX !== comp.originX || comp._lastClipOriginY !== comp.originY) {
        for (const item of comp.items) this._combineClips(comp, item.template, item);
        comp._lastClipOriginX = comp.originX;
        comp._lastClipOriginY = comp.originY;
      } else {
        // Ensure clipSetId resolved at least once.
        for (const item of comp.items) {
          if (item.clipChainScreen === null) this._combineClips(comp, item.template, item);
        }
      }

      // Two-bucket per component: non-positioned items first, then positioned items.
      // Within each bucket, items sort by (zClass phase, subOrder, templateIndex) so
      // negative zClass precedes zero/positive while preserving template subOrder inside a phase.
      // The positioned bucket must not swallow a canvas/live anchor: buildDrawPlan
      // keeps anchored splits at their canonical position (it does not reorder
      // hard splits across the positioned partition), so a positioned anchor
      // declared between flow items would paint after every flow HUD item
      // (covering it) and an anchor declared first would still land after flow
      // HUD (hiding the external canvas under the opaque HUD). Canvas/live
      // anchors therefore splice back into the flow bucket at their subOrder
      // position (after negative-z flow, before first zero/positive flow with
      // subOrder >= anchor's). Ordinary positioned items keep the bucket.
      const flowEntries = [];
      const posEntries = [];
      const anchorEntries = [];
      for (const item of comp.items) {
        const t = item.template;
        if (t.barrier) {
          flowEntries.push(item);
          continue;
        }
        if (t.liveBarrier === true || t.canvasBarrier === true) anchorEntries.push(item);
        else if (t.positioned) posEntries.push(item);
        else flowEntries.push(item);
      }
      const byPhaseAndSubOrder = (a, b) => {
        const za = this._itemZIndex(comp, a.template);
        const zb = this._itemZIndex(comp, b.template);
        // Negative zClass paints before zero/positive within a bucket: phase
        // 0 (negative) sorts ahead of phase 1.
        const pa = za < 0 ? 0 : 1;
        const pb = zb < 0 ? 0 : 1;
        if (pa !== pb) return pa - pb;
        if (a.template.subOrder !== b.template.subOrder) return a.template.subOrder - b.template.subOrder;
        return a.template.templateIndex - b.template.templateIndex;
      };
      flowEntries.sort(byPhaseAndSubOrder);
      posEntries.sort(byPhaseAndSubOrder);
      anchorEntries.sort(byPhaseAndSubOrder);

      // Splice each anchor into the flow bucket at its subOrder seam. The
      // negative-z flow segment is pinned (anchors paint after it, matching
      // the bucket order), so the seam search starts at the first
      // non-negative flow entry; anchors with equal keys keep template order
      // and no flow item crosses the anchor -- flow relative order is
      // unchanged, only the seam position of the anchor changes.
      let negFlowCount = 0;
      while (negFlowCount < flowEntries.length
        && this._itemZIndex(comp, flowEntries[negFlowCount].template) < 0) {
        negFlowCount += 1;
      }
      for (const anchor of anchorEntries) {
        let insertAt = negFlowCount;
        let foundPinned = false;
        for (let i = flowEntries.length - 1; i >= negFlowCount; i -= 1) {
          const f = flowEntries[i].template;
          const a = anchor.template;
          if (f.subOrder < a.subOrder
            || (f.subOrder === a.subOrder && f.templateIndex < a.templateIndex)) {
            insertAt = i + 1;
            foundPinned = true;
            break;
          }
        }
        if (!foundPinned) insertAt = negFlowCount;
        flowEntries.splice(insertAt, 0, anchor);
      }

      const orderedLocal = [...flowEntries, ...posEntries];
      let localOrder = 0;
      for (const item of orderedLocal) {
        const positioned = item.template.barrier ? false : item.template.positioned;
        const planItem = this._buildPlanItem(comp, item, compOrder, localOrder, positioned);
        localOrder += 1;
        candidateItems.push(planItem);
      }
      comp.dirtyVisibility = false;
    }

    const hiddenItemCount = candidateItems.reduce((acc, it) => acc + (it.visible === false ? 1 : 0), 0);
    let outsideViewportCount = 0;
    if (viewport && doCull) {
      const cullResult = cullItemsByViewport(candidateItems, viewport, { cullMargin });
      const outsideIds = new Set();
      for (const entry of cullResult.culled) {
        if (entry.reason !== 'hidden') outsideIds.add(entry.id);
      }
      outsideViewportCount = outsideIds.size;
      // Keep visible:false items in items passed to buildDrawPlan (so hiddenCount matches
      // buildDrawPlan.stats.hiddenCount); drop only outside-viewport items before buildDrawPlan.
      this._outsideIdsForFrame = outsideIds;
    } else {
      this._outsideIdsForFrame = new Set();
    }
    const itemsForPlan = this._outsideIdsForFrame.size > 0
      ? candidateItems.filter((it) => !this._outsideIdsForFrame.has(it.id))
      : candidateItems;
    const culledCount = hiddenItemCount + outsideViewportCount;

    const ibOpts = {
      baseByteOffset: this.baseByteOffset,
      packedBaseByteOffset: this.packedBaseByteOffset,
    };
    if (this.slotStrideFixed || !this.mixedStrides) {
      ibOpts.stride = this.slotStride;
      ibOpts.slotSpan = span;
      ibOpts.poolSlotIndexResolver = (slotId) => slotId - this.firstSlotId;
    } else {
      ibOpts.poolSlotIndexResolver = (slotId) => slotId - this.firstSlotId;
    }

    // Canvas/live anchors split the frame in buildDrawPlan at the position
    // they occupy in this sorted candidate list, but buildDrawPlan's
    // comparator partitions by `positioned` before it ever consults
    // orderPath, so a positioned anchor would be dragged behind every flow
    // item (covering the HUD) and a positioned background behind a flow HUD
    // in a later component. When a visible anchor is present the builder has
    // already resolved the intended paint order (component zIndex, then the
    // per-component bucket/subOrder sort above), so hand the plan neutral
    // sort fields and let orderPath carry that order verbatim. Scenes without
    // an anchor keep the plan's positioned/z semantics untouched. The
    // candidate items returned to callers keep their real fields.
    const hasCanvasSplit = itemsForPlan.some((it) => it.visible !== false
      && (it.liveBarrier === true || it.canvasBarrier === true));
    const planItems = hasCanvasSplit
      ? itemsForPlan.map((it) => {
        // Template items were validated at registration and _buildPlanItem
        // validated the resolved extraItemFields merge; re-validate the
        // resolved sort fields before neutralizing so an invalid value can
        // never fail open on this path.
        validateResolvedPlanItemSortFields(it);
        const isTextPassItem = it.textPass === true
          || (typeof it.zClass === 'string' && it.zClass.trim().toLowerCase().startsWith('text'));
        if (isTextPassItem) {
          const copy = { ...it, positioned: false, zClass: 'textPass' };
          delete copy.zIndex;
          return copy;
        }
        return { ...it, positioned: false, zIndex: 0, zClass: 'zero' };
      })
      : itemsForPlan;
    const plan = buildDrawPlan(planItems, { clipInterner: this.clipInterner });
    const ibResult = buildOrderIb(plan, ibOpts);
    const orderIndex = ibResult.orderIndex;

    const slotByteRanges = new Map();
    for (const item of this.itemsBySlot.values()) {
      const slotIndexInSpan = item.slotId - this.firstSlotId;
      const poolByteOffset = this.baseByteOffset + slotIndexInSpan * span;
      const tuple = ibResult.slotRange.get(item.slotId);
      if (tuple) {
        slotByteRanges.set(item.slotId, tuple);
      } else {
        // Hidden/culled slots keep their fixed pool byte offset; packIndex is -1 (not drawn)
        // and the range covers only the instance stride, never the wider pool span.
        slotByteRanges.set(item.slotId, Object.freeze([-1, poolByteOffset, ceilToMultiple(item.stride, POOL_SLOT_ALIGNMENT)]));
      }
    }

    // Build component-level instanceSlots summary for callers that want component -> slot mapping.
    const componentSlots = new Map();
    for (const comp of this.components.values()) {
      componentSlots.set(comp.componentId, comp.items.map((it) => it.slotId));
    }

    const stats = {
      drawCalls: plan.stats.drawCalls,
      instancedDrawCalls: plan.stats.instancedDrawCalls,
      instanceCount: plan.stats.instanceCount,
      barrierCount: plan.stats.barrierCount,
      canvasDrawCalls: plan.stats.canvasDrawCalls,
      liveDrawCalls: plan.stats.liveDrawCalls,
      canvasBarrierCount: plan.stats.canvasBarrierCount,
      liveBarrierCount: plan.stats.liveBarrierCount,
      culledCount,
      culledOutsideViewportCount: outsideViewportCount,
      hiddenCount: plan.stats.hiddenCount,
      hiddenOrInvisibleCount: hiddenItemCount,
      batches: plan.stats.batches,
      singleDrawCalls: plan.stats.singleDrawCalls,
      totalSlotCount: this._poolSlotCount,
      allocatedSlotCount: this._poolSlotCount,
      poolByteLength: span * this._poolSlotCount,
      slotSpan: span,
      slotStride: this.slotStride,
      frameSerial: this._frameSerial,
    };

    const result = {
      plan,
      orderIndex,
      slotByteRanges,
      stats,
      // Supplemental integration fields (non-conflicting with required keys):
      slotRange: ibResult.slotRange,
      slotToPack: ibResult.slotToPack,
      packToSlot: ibResult.packToSlot,
      runs: ibResult.runs,
      ib: ibResult,
      orderIb: ibResult,
      items: candidateItems,
      componentSlots,
      slotSpan: span,
      poolByteLength: stats.poolByteLength,
      poolData: this.poolF32,
      uploadTracker: this.uploadTracker,
    };

    this._lastOrderIndex = orderIndex;
    this._lastIbResult = ibResult;
    this._lastResult = result;
    this._needsRebuild = false;
    return result;
  }

  diffWithPreviousOrder(nextOrderIndex) {
    return diffOrderIndex(this._lastOrderIndex, nextOrderIndex);
  }

  diffOrderIndex(prev, next, opts) {
    return diffOrderIndex(prev, next, opts);
  }

  consumeUploads(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const raw = opts.rawRanges === true;
    if (raw) {
      const dirty = this.uploadTracker.getDirtyRangesBySlot();
      this.uploadTracker.clear();
      return dirty;
    }
    return this.uploadTracker.consumeUploads(opts);
  }

  consumeDirtyRanges() {
    return this.consumeUploads({ rawRanges: true });
  }

  getPoolBytes() {
    return this.poolBytes.subarray(0, this.getPoolByteLength());
  }

  getInstanceBytes(slotId) {
    requireNonNegativeInt(slotId, 'slotId');
    const span = this._poolSpan();
    if (!this.itemsBySlot.has(slotId)) {
      throw new RangeError(`getInstanceBytes: unknown slot ${describeValue(slotId)}`);
    }
    const idx = slotId - this.firstSlotId;
    const start = idx * span;
    return this.poolBytes.slice(start, start + this.slotStride);
  }

  getPoolByteLength() {
    return this._poolSlotCount * this._poolSpan();
  }

  markAllInitialUploads() {
    const span = this._poolSpan();
    for (const item of this.itemsBySlot.values()) {
      this.uploadTracker.markInstanceFieldDirty(item.slotId - this.firstSlotId, 0, Math.min(span, item.stride));
    }
    return this;
  }

  removeComponent(componentId) {
    if (!this.components.has(componentId)) return false;
    const comp = this.components.get(componentId);
    for (const item of comp.items) {
      this.itemsBySlot.delete(item.slotId);
      this.uploadTracker.clearSlotDirty(item.slotId - this.firstSlotId);
    }
    this.components.delete(componentId);
    this.componentOrder = this.componentOrder.filter((id) => id !== componentId);
    this._needsRebuild = true;
    return true;
  }
}

export function createSceneBuilder(options = {}) {
  return new SceneBuilder(options);
}

export default createSceneBuilder;
