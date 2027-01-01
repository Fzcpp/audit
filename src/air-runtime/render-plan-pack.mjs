/**
 * AIR runtime RenderPlan packing: instance-field mapping, clip-path prepacking and the packed
 * float buffer writer. Pure functions; no host globals.
 */

import { BORDER_STYLE } from '../air-contracts/style-contract.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND, writeInstance } from '../air-contracts/instance-layout.mjs';
import { ClipShapeTableBuilder } from '../air-render/batch.mjs';
import { finiteOr, normalizeColor4 } from './style-record-v2-normalize.mjs';

import {
  BORDER_STYLE_BY_NAME,
  DEFAULT_COLOR,
  DEFAULT_UV,
  IDENTITY_MATRIX,
  NO_CLIP,
  TRANSPARENT,
  enumFrom,
  exactInt,
} from './render-plan-base.mjs';
import { normalizeTextStrokeRecord, normalizeTransformOriginRecord } from './render-plan-style.mjs';


export const INSTANCE_FLAGS = Object.freeze({
  NONE: 0,
  OUTER_SHADOW: 1,
  INSET_SHADOW: 2,
  ALPHA_FROM_R: 4,
  GRADIENT_REPEAT: 8,
  UV_FLIP_Y: 16,
  GLYPH_STROKE: 64,
  // M1420: polygon clip-path slot flag (matches air-render/shaders.mjs
  // INSTANCE_FLAGS.CLIP_PATH; aParams.z carries the clip table row slot).
  CLIP_PATH: 128,
});


// M712: resolve one origin axis against the item rect size, mirroring
// `air-render/batch.mjs` `originTokenPx` / `air-input` `parseOriginToken`
// (keyword/percentage/`px` strings, numbers verbatim; invalid -> null).
function resolveOriginAxisPx(tok, axis, width, height) {
  if (typeof tok === 'number') return Number.isFinite(tok) ? tok : null;
  if (typeof tok !== 'string') return null;
  const t = tok.trim().toLowerCase();
  if (t === '') return null;
  const base = axis === 'x' ? width : height;
  if (t === 'center') return base * 0.5;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return base;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return base;
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return (!m[2] || m[2] === 'px') ? v : (v * base) / 100;
}


// M712: resolve a normalized transform-origin token against an item rect into the shader's local
// origin slots `[originX, originY]` (CSS px relative to the rect top-left). A completely invalid
// token resolves to [0, 0] (the legacy top-left pivot).
export function resolveTransformOriginPx(origin, rect) {
  const normalized = normalizeTransformOriginRecord(origin);
  if (!normalized || !Array.isArray(rect) || rect.length < 4) return [0, 0];
  const width = Math.max(0, finiteOr(Number(rect[2]), 0));
  const height = Math.max(0, finiteOr(Number(rect[3]), 0));
  const ox = resolveOriginAxisPx(normalized.x, 'x', width, height);
  const oy = resolveOriginAxisPx(normalized.y, 'y', width, height);
  return [
    cleanZeroOr0(ox === null ? 0 : ox),
    cleanZeroOr0(oy === null ? 0 : oy),
  ];
}


function cleanZeroOr0(v) {
  return v === 0 ? 0 : v;
}


const FROZEN_ZERO4 = Object.freeze([0, 0, 0, 0]);


/**
 * Default quads returned for absent item fields are shared frozen constants (`FROZEN_ZERO4`,
 * `DEFAULT_COLOR`, `TRANSPARENT`, `NO_CLIP`, `DEFAULT_UV`): `writeInstance` only reads fields,
 * while `aParams` and the matrix slots stay freshly allocated (`packRenderPlan` stamps clip slots
 * into `aParams`). Pure: map one RenderPlan item into named contract instance fields (`aPosSize`
 * ... `aUVRect`). `item.extra` / `item.flags` / `item.uvRect` already carry the shader slot values
 * (see module header).
 */
export function renderPlanItemToInstanceFields(item) {
  if (!item || typeof item !== 'object') throw new TypeError('renderPlanItemToInstanceFields: item is required');
  const hasRect = Array.isArray(item.rect) && item.rect.length >= 4;
  const rect = hasRect ? item.rect : FROZEN_ZERO4;
  const values = hasRect
    ? [
      finiteOr(Number(rect[0]), 0),
      finiteOr(Number(rect[1]), 0),
      finiteOr(Number(rect[2]), 0),
      finiteOr(Number(rect[3]), 0),
    ]
    : FROZEN_ZERO4;
  let m0 = IDENTITY_MATRIX[0];
  let m1 = IDENTITY_MATRIX[1];
  let m2 = IDENTITY_MATRIX[2];
  let m3 = IDENTITY_MATRIX[3];
  let m4 = IDENTITY_MATRIX[4];
  let m5 = IDENTITY_MATRIX[5];
  if (Array.isArray(item.matrix) && item.matrix.length === 6) {
    m0 = finiteOr(Number(item.matrix[0]), 0);
    m1 = finiteOr(Number(item.matrix[1]), 0);
    m2 = finiteOr(Number(item.matrix[2]), 0);
    m3 = finiteOr(Number(item.matrix[3]), 0);
    m4 = finiteOr(Number(item.matrix[4]), 0);
    m5 = finiteOr(Number(item.matrix[5]), 0);
  }
  const hasRadius = Array.isArray(item.radius) && item.radius.length >= 4;
  const radius = hasRadius
    ? [
      Math.max(0, finiteOr(Number(item.radius[0]), 0)),
      Math.max(0, finiteOr(Number(item.radius[1]), 0)),
      Math.max(0, finiteOr(Number(item.radius[2]), 0)),
      Math.max(0, finiteOr(Number(item.radius[3]), 0)),
    ]
    : FROZEN_ZERO4;
  // M1492: vertical ellipse radii travel in item.radiusY; absent means circle
  // (ry mirrors rx), keeping legacy items unchanged.
  const radiusY = Array.isArray(item.radiusY) && item.radiusY.length >= 4
    ? [
      Math.max(0, finiteOr(Number(item.radiusY[0]), 0)),
      Math.max(0, finiteOr(Number(item.radiusY[1]), 0)),
      Math.max(0, finiteOr(Number(item.radiusY[2]), 0)),
      Math.max(0, finiteOr(Number(item.radiusY[3]), 0)),
    ]
    : (hasRadius ? [radius[0], radius[1], radius[2], radius[3]] : FROZEN_ZERO4);
  const color = item.color === null || item.color === undefined
    ? DEFAULT_COLOR
    : normalizeColor4(item.color, DEFAULT_COLOR);
  const borderColor = item.borderColor === null || item.borderColor === undefined
    ? TRANSPARENT
    : normalizeColor4(item.borderColor, TRANSPARENT);
  const extra = Array.isArray(item.extra) && item.extra.length >= 4
    ? [
      finiteOr(Number(item.extra[0]), 0),
      finiteOr(Number(item.extra[1]), 0),
      finiteOr(Number(item.extra[2]), 0),
      finiteOr(Number(item.extra[3]), 0),
    ]
    : FROZEN_ZERO4;
  const clip = Array.isArray(item.clipRect) && item.clipRect.length >= 4
    ? [
      finiteOr(Number(item.clipRect[0]), 0),
      finiteOr(Number(item.clipRect[1]), 0),
      finiteOr(Number(item.clipRect[2]), 0),
      finiteOr(Number(item.clipRect[3]), 0),
    ]
    : NO_CLIP;
  const uvSource = item.glyphUvs || item.uvRect || DEFAULT_UV;
  const uv = uvSource === DEFAULT_UV
    ? DEFAULT_UV
    : (Array.isArray(uvSource) && uvSource.length >= 4
      ? [
        finiteOr(Number(uvSource[0]), 0),
        finiteOr(Number(uvSource[1]), 0),
        finiteOr(Number(uvSource[2]), 1),
        finiteOr(Number(uvSource[3]), 1),
      ]
      : DEFAULT_UV);
  const kind = finiteOr(Number(item.kind), RENDER_KIND.BOX);
  const texPage = exactInt(item.texOrAtlasPage !== undefined ? item.texOrAtlasPage : (typeof item.textureRef === 'number' ? item.textureRef : 0), 0);
  const aux = exactInt(item.auxHandle !== undefined ? item.auxHandle : -1, -1);
  let flags = exactInt(item.flags, 0);
  // Shadow items carry `extra = [blur, spread, offsetX, offsetY]`; their
  // extra[1] is spread, not a border pattern, so it must never be read as
  // BORDER_STYLE.DASHED/DOTTED by the BOX border-slot branches below.
  const shadowItem = item.role === 'shadow'
    || (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
  let packedExtra = extra;
  let packedBorderColor = borderColor;
  // M1391: BOX border pattern lives in aExtra[EXTRA_SLOTS.borderPattern] = aExtra[1], read by
  // MAIN_FRAGMENT_SHADER as vExtra.y (int(vExtra.y + 0.5) = borderPattern). Emitted dashed/
  // dotted border items carry the explicit `aExtra` quad; manually built items with only
  // `borderStyle` derive the same slot so the two paths never drift.
  if (kind === RENDER_KIND.BOX || kind === 0) {
    if (Array.isArray(item.aExtra) && item.aExtra.length >= 4) {
      packedExtra = [0, 1, 2, 3].map((i) => finiteOr(Number(item.aExtra[i]), 0));
    } else if (!shadowItem) {
      const pattern = enumFrom(item.borderStyle, BORDER_STYLE_BY_NAME, 0);
      if (pattern === BORDER_STYLE.DASHED || pattern === BORDER_STYLE.DOTTED) {
        packedExtra = [extra[0], pattern, extra[2], extra[3]];
      }
    }
  }
  // M1391 rework: dashed/dotted BOX items pack their per-side widths into the
  // idle aUVRect slot (GLSL vUVRect; see emitItem). Manually built items with
  // `borderWidths` derive the same encoding; uniform dashed packs the
  // all-zero sentinel so the shader's all-equal check stays on the uniform
  // path. Solid BOX UVs are untouched (byte-identical).
  let packedUV = uv;
  if (!shadowItem && (kind === RENDER_KIND.BOX || kind === 0)) {
    const packedPattern = Math.round(finiteOr(packedExtra[1], 0));
    if (packedPattern === BORDER_STYLE.DASHED || packedPattern === BORDER_STYLE.DOTTED) {
      if (Array.isArray(item.borderWidths) && item.borderWidths.length >= 4) {
        const widths4 = [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(item.borderWidths[i]), 0)));
        packedUV = (widths4[0] === widths4[1] && widths4[1] === widths4[2] && widths4[2] === widths4[3])
          ? [0, 0, 0, 0]
          : widths4;
      } else if (!Array.isArray(item.uvRect)) {
        packedUV = [0, 0, 0, 0];
      }
    }
  }
  // M625: GLYPH text-stroke encodes exactly like air-render batch.mjs (flag bit 6,
  // aExtra [width, sdfRadiusPx=1.5, 0, 0], stroke color in aBorderColor). Items without
  // a valid stroke keep their historical flags/extra/borderColor byte-identically.
  if (kind === RENDER_KIND.GLYPH) {
    const stroke = normalizeTextStrokeRecord(item.textStroke);
    if (stroke) {
      flags |= INSTANCE_FLAGS.GLYPH_STROKE;
      packedExtra = [stroke.width, 1.5, 0, 0];
      packedBorderColor = stroke.color;
    }
  }
  // M712: a carried transform-origin token resolves against the item rect into the shader's local
  // origin slots (like `createInstanceFields` in air-render/batch.mjs), so a baked skew/rotate
  // pivots about the origin (CSS default center) instead of the top-left. Absent/invalid origins
  // keep the historical `[0, 0]` slots byte-identically, and explicit `[ox, oy]` / `originX` /
  // `originY` fields on the item win over the token when present.
  let originX = 0;
  let originY = 0;
  if (item.transformOrigin !== undefined && item.transformOrigin !== null) {
    const resolved = resolveTransformOriginPx(item.transformOrigin, values);
    originX = resolved[0];
    originY = resolved[1];
  } else if (item.origin !== undefined && item.origin !== null) {
    const resolved = resolveTransformOriginPx(item.origin, values);
    originX = resolved[0];
    originY = resolved[1];
  }
  if (Array.isArray(item.originPx) && item.originPx.length >= 2) {
    originX = finiteOr(Number(item.originPx[0]), 0);
    originY = finiteOr(Number(item.originPx[1]), 0);
  } else if (item.originX !== undefined || item.originY !== undefined) {
    originX = finiteOr(Number(item.originX), 0);
    originY = finiteOr(Number(item.originY), 0);
  }
  return {
    aPosSize: values,
    aMatLoc1: [m0, m1, m2, m3],
    aMatLoc2: [m4, m5, originX, originY],
    aRadius: radius,
    aRadiusY: radiusY,
    aColor: color,
    aParams: [kind, Math.max(0, texPage), aux, flags],
    aExtra: packedExtra,
    aBorderColor: packedBorderColor,
    aClipRect: clip,
    aUVRect: packedUV,
  };
}


// M1420: prepacked clip-path resolution. packRenderPlan output is consumed
// directly by the renderer whenever its legacy-repack gate is skipped (for
// example runtime cumulative backdrop-segment views, where the packed prefix
// count differs from the full draw-view item count), so the packer itself
// interns concrete clip shapes into the clip data-texture table, stamps
// CLIP_PATH + the row slot in aParams[2..3], and returns the table descriptor
// as `clipTable`. Resolution mirrors renderer.mjs M788 R2 / M1415: an item's
// own resolvedClipPath wins, an explicit clipSlot/clipHandle is caller-owned,
// plain descendants inherit through the plan tree ancestry maps
// (nodeParentIds / nodeClipShapes) when published, else the paint-order /
// bbox containment fallback. Clip-free plans (no resolved shapes, no clip
// slots, no ancestry shapes) skip this pass and keep their exact prior result
// shape and byte-identical packed buffer.
//
// M1420 P2-1: the shared builder context rides the caller's options object as
// an enumerable own Symbol property so host `target` packOptions spreads
// (`{ ...basePackOptions, target: scratch }`, runtime.mjs full/draw/segment
// packs) copy the same context reference and keep slot numbering stable across
// every segment of one frame. The Symbol is enumerable so object spread copies
// it; options objects that cannot be mutated (Object.freeze / sealed / hostile
// hosts) fall back to a WeakMap keyed by a plan-carried ancestry object
// (`nodeClipShapes` / `nodeParentIds`, shared by identity across segment and
// draw views) and then by the options object identity — never throwing.
const PACK_CLIP_CTX_SYMBOL = Symbol('airRuntime.clipPackContext');

const sharedPackClipBuilders = new WeakMap();


function packClipContextOf(clipOptions) {
  if (!clipOptions || typeof clipOptions !== 'object') return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(clipOptions, PACK_CLIP_CTX_SYMBOL)) return null;
    const ctx = clipOptions[PACK_CLIP_CTX_SYMBOL];
    if (ctx && typeof ctx === 'object'
      && ctx.builder && typeof ctx.builder.addShape === 'function'
      && typeof ctx.builder.build === 'function') {
      return ctx;
    }
  } catch (_packClipCtxReadError) { /* hostile options: treat as absent */ }
  return null;
}


function attachPackClipContext(clipOptions, builder) {
  if (!clipOptions || typeof clipOptions !== 'object') return;
  try {
    clipOptions[PACK_CLIP_CTX_SYMBOL] = { builder };
  } catch (_packClipCtxWriteError) { /* frozen/sealed/hostile options: WeakMap fallback */ }
}


function packClipItemPick(item, key) {
  if (!item || typeof item !== 'object') return undefined;
  try {
    if (Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined) return item[key];
    const inner = item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? item.fields : null;
    if (inner && Object.prototype.hasOwnProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
  } catch (_packClipPickError) { /* hostile getter: treat as absent */ }
  return undefined;
}


function packClipItemInfo(item) {
  const info = { shape: null, hasSignal: false, hasSlot: false, slot: null };
  if (!item || typeof item !== 'object') return info;
  try {
    const shape = packClipItemPick(item, 'resolvedClipPath');
    if (shape !== undefined && shape !== null) {
      info.shape = shape;
      info.hasSignal = true;
    }
    const symbolic = packClipItemPick(item, 'clipPath');
    if (symbolic !== undefined && symbolic !== null) info.hasSignal = true;
    let slotRaw = packClipItemPick(item, 'clipSlot');
    if (slotRaw === undefined) slotRaw = packClipItemPick(item, 'clipHandle');
    if (typeof slotRaw === 'number' && Number.isFinite(slotRaw) && Math.round(slotRaw) >= 0) {
      info.slot = Math.round(slotRaw);
      info.hasSlot = true;
    }
  } catch (_packClipInfoError) { /* hostile item: keep no-signal */ }
  return info;
}


function packClipItemNodeId(item) {
  const raw = packClipItemPick(item, 'nodeId');
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return -1;
}


function packClipLookup(map, key) {
  if (map === null || map === undefined) return undefined;
  try {
    if (typeof map.get === 'function') return map.get(key);
    if (typeof map !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
    const asString = String(key);
    if (Object.prototype.hasOwnProperty.call(map, asString)) return map[asString];
    if (typeof key === 'string') {
      const asNumber = Number(key);
      if (Number.isInteger(asNumber) && Object.prototype.hasOwnProperty.call(map, asNumber)) return map[asNumber];
    }
  } catch (_packClipLookupError) { /* hostile map: treat as absent */ }
  return undefined;
}


function packClipAncestryOf(plan) {
  if (!plan || typeof plan !== 'object' || ArrayBuffer.isView(plan) || Array.isArray(plan)) return null;
  try {
    const parents = plan.nodeParentIds !== undefined && plan.nodeParentIds !== null ? plan.nodeParentIds : null;
    const shapes = plan.nodeClipShapes !== undefined && plan.nodeClipShapes !== null ? plan.nodeClipShapes : null;
    if (parents === null && shapes === null) return null;
    return { nodeParentIds: parents, nodeClipShapes: shapes };
  } catch (_packClipAncestryError) {
    return null;
  }
}


function packClipAncestryHasShapes(ancestry) {
  if (!ancestry || ancestry.nodeClipShapes === null || ancestry.nodeClipShapes === undefined) return false;
  try {
    const shapes = ancestry.nodeClipShapes;
    if (typeof shapes.get === 'function' && typeof shapes.size === 'number') return shapes.size > 0;
    return Object.keys(shapes).length > 0;
  } catch (_packClipShapesError) {
    return false;
  }
}


function packClipTreeShape(nodeId, ancestry) {
  if (!ancestry || typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId < 0) return null;
  let current = nodeId;
  for (let depth = 0; depth < 2048; depth += 1) {
    const shape = packClipLookup(ancestry.nodeClipShapes, current);
    if (shape !== undefined && shape !== null && typeof shape === 'object') return shape;
    const parent = packClipLookup(ancestry.nodeParentIds, current);
    if (parent === undefined || parent === null || parent === -1 || parent === '-1') return null;
    if (typeof parent !== 'number' && typeof parent !== 'string') return null;
    const next = typeof parent === 'string' && /^-?\d+$/.test(parent) ? Number(parent) : parent;
    if (next === current) return null;
    current = next;
  }
  return null;
}


function packClipItemRect(item) {
  const readRect = (value) => {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.length === 'number' && value.length >= 4) {
      const r = [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])];
      return r.every(Number.isFinite) ? r : null;
    }
    const r = [
      Number(value.x !== undefined ? value.x : value.left),
      Number(value.y !== undefined ? value.y : value.top),
      Number(value.w !== undefined ? value.w : (value.width !== undefined ? value.width : 0)),
      Number(value.h !== undefined ? value.h : (value.height !== undefined ? value.height : 0)),
    ];
    return r.every(Number.isFinite) ? r : null;
  };
  try {
    return readRect(packClipItemPick(item, 'clipBox')) || readRect(packClipItemPick(item, 'rect'));
  } catch (_packClipRectError) {
    return null;
  }
}


function packClipRectsOverlap(a, b) {
  if (!a || !b) return false;
  return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3];
}


function packClipLegacyInherited(items) {
  const inherited = new Map();
  const stack = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const info = packClipItemInfo(item);
    const rect = packClipItemRect(item);
    if (!info.hasSignal && !info.hasSlot) {
      while (stack.length > 0 && rect && !packClipRectsOverlap(rect, stack[stack.length - 1].rect)) stack.pop();
      if (rect && stack.length > 0) inherited.set(i, stack[stack.length - 1].shape);
    }
    if (info.shape !== null) {
      stack.push({ shape: info.shape, rect: rect || [0, 0, 0, 0] });
    } else if (info.hasSignal || info.hasSlot) {
      stack.length = 0;
    }
  }
  return inherited;
}


// Returns null when the plan carries no clip geometry/slot/ancestry shapes at
// all (clip-free fast path); otherwise one `{ shape, slot }` entry per item
// (shape/slot null for unclipped items) so multi-call packs with shared
// options still return the shared clip table descriptor on clip-free slices.
function resolvePackClipInputs(items, ancestry) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let anyShapeOrSlot = false;
  for (let i = 0; i < items.length; i += 1) {
    const info = packClipItemInfo(items[i]);
    if (info.shape !== null || info.slot !== null) anyShapeOrSlot = true;
  }
  const ancestryShapes = packClipAncestryHasShapes(ancestry);
  if (!anyShapeOrSlot && !ancestryShapes) return null;
  const hasAncestry = ancestry !== null;
  let legacy = null;
  const legacyShapes = () => {
    if (legacy === null) legacy = packClipLegacyInherited(items);
    return legacy;
  };
  const inputs = new Array(items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const info = packClipItemInfo(item);
    let shape = info.shape;
    if (shape === null && !info.hasSignal && !info.hasSlot) {
      const nodeId = packClipItemNodeId(item);
      if (hasAncestry && nodeId >= 0) shape = packClipTreeShape(nodeId, ancestry);
      else shape = legacyShapes().get(i) || null;
    }
    inputs[i] = { shape, slot: info.slot };
  }
  return inputs;
}


/**
 * Pure: pack a RenderPlan into a contiguous Float32Array instance buffer (INSTANCE_STRIDE_FLOATS floats per item) using contract
 * field names/offsets. Returns `{ buffer, instanceCount, strideFloats, byteLength, floatLength, gradTable }`
 * plus `clipTable` (a ClipShapeTableBuilder descriptor) when the plan carries resolved clip-path geometry /
 * clip slots / tree clip ancestry. See the module header (Instance packing) for the M1420 clip contract.
 */
export function packRenderPlan(plan, options = {}) {
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const count = items.length;
  const customWriter = options && typeof options.writeInstance === 'function' ? options.writeInstance : null;
  const target = options && options.target instanceof Float32Array ? options.target : null;
  const floatLength = count * INSTANCE_STRIDE_FLOATS;
  if (target && target.length < floatLength) {
    throw new RangeError(`packRenderPlan: target Float32Array length ${target.length} < required ${floatLength}`);
  }
  const buffer = target || new Float32Array(floatLength);
  const writer = customWriter || writeInstance;
  const clipAncestry = packClipAncestryOf(plan);
  const clipInputs = resolvePackClipInputs(items, clipAncestry);
  const clipOptions = options && typeof options === 'object' ? options : null;
  const explicitClipBuilder = clipOptions
    && clipOptions.clipTableBuilder
    && typeof clipOptions.clipTableBuilder.addShape === 'function'
    && typeof clipOptions.clipTableBuilder.build === 'function'
    ? clipOptions.clipTableBuilder
    : null;
  const suppliedClipTable = clipOptions && clipOptions.clipTable !== undefined && clipOptions.clipTable !== null
    ? clipOptions.clipTable
    : null;
  let clipInputsHaveShapes = false;
  if (clipInputs !== null) {
    for (let i = 0; i < clipInputs.length; i += 1) {
      if (clipInputs[i].shape !== null && clipInputs[i].shape !== undefined) {
        clipInputsHaveShapes = true;
        break;
      }
    }
  }
  const useSuppliedTableOnly = clipInputs !== null && suppliedClipTable !== null && explicitClipBuilder === null && !clipInputsHaveShapes;
  let clipBuilder = explicitClipBuilder;
  // P3-1: when options is frozen and the plan carries no ancestry carrier
  // (nodeClipShapes / nodeParentIds), spread clones of that frozen options
  // object cannot share this builder across clones; production runtime
  // segment/draw views always carry the shared plan ancestry maps, which is
  // the contract that keeps slots consistent there.
  const ensureClipBuilder = () => {
    if (clipBuilder !== null) return clipBuilder;
    if (clipOptions !== null) {
      const existingCtx = packClipContextOf(clipOptions);
      if (existingCtx) {
        clipBuilder = existingCtx.builder;
        return clipBuilder;
      }
      const carrierKey = clipAncestry
        ? (clipAncestry.nodeClipShapes && typeof clipAncestry.nodeClipShapes === 'object'
          ? clipAncestry.nodeClipShapes
          : (clipAncestry.nodeParentIds && typeof clipAncestry.nodeParentIds === 'object'
            ? clipAncestry.nodeParentIds
            : null))
        : null;
      let shared = null;
      if (carrierKey !== null) {
        shared = sharedPackClipBuilders.get(carrierKey) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(carrierKey, shared);
        }
      } else {
        shared = sharedPackClipBuilders.get(clipOptions) || null;
        if (!shared) {
          shared = new ClipShapeTableBuilder();
          sharedPackClipBuilders.set(clipOptions, shared);
        }
      }
      clipBuilder = shared;
      attachPackClipContext(clipOptions, clipBuilder);
      return clipBuilder;
    }
    clipBuilder = new ClipShapeTableBuilder();
    return clipBuilder;
  };
  if (clipInputs !== null && !useSuppliedTableOnly) ensureClipBuilder();
  for (let i = 0; i < count; i++) {
    const fields = renderPlanItemToInstanceFields(items[i]);
    if (clipInputs !== null) {
      const entry = clipInputs[i];
      const params = Array.isArray(fields.aParams) ? fields.aParams : null;
      if (params) {
        if (entry.shape !== null && entry.shape !== undefined) {
          const slot = ensureClipBuilder().addShape(entry.shape);
          if (slot >= 0) {
            params[2] = slot;
            params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
          } else {
            // Present-but-invalid shape: fail closed to rect-only (mirrors
            // batch.mjs applyClipSlotToInstance).
            params[3] = Math.round(finiteOr(params[3], 0)) & ~INSTANCE_FLAGS.CLIP_PATH;
            params[2] = -1;
          }
        } else if (entry.slot !== null) {
          params[2] = entry.slot;
          params[3] = Math.round(finiteOr(params[3], 0)) | INSTANCE_FLAGS.CLIP_PATH;
        }
      }
    }
    writer(buffer, i, fields);
  }
  const result = {
    buffer,
    instanceCount: count,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: floatLength * 4,
    floatLength,
    gradTable: plan && plan.gradTable ? plan.gradTable : null,
  };
  if (clipInputs !== null) {
    if (useSuppliedTableOnly) result.clipTable = suppliedClipTable;
    else if (clipBuilder !== null) result.clipTable = clipBuilder.build();
  }
  return result;
}
