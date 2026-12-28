// Conservative viewport culling. Items whose bounds cannot be proven outside the
// viewport (missing/invalid rect) stay visible; culled items keep their logical slot ids.
//
// Hidden paint suppression (reason 'hidden', checked before viewport culling): visible===false,
// visibility 'hidden'/'collapse', opacity===0 and display 'none' — the same vocabulary
// order.mjs uses in buildDrawPlan. visibility:'visible' / opacity>0 items stay subject to
// normal offscreen culling.
//
// Opt-in clip-aware tightening (opts.clipAware === true): an item may additionally use its
// clip rect (item.clipRect / item.clip / first clipChain entry rect) intersected with its
// paint rect as the effective paint rect, and zero-area rects (after intersection, or the
// raw rect itself when no clip applies) are culled with reason 'zero-area'. Items flagged
// paintOutsideRect / drawsOutsideBox / overflowVisible, or carrying no provable rect/clip,
// always stay visible. Default behavior (the 96px margin, inclusive-edge intersection and
// hidden handling) is unchanged when clipAware is off.

export const CULL_MARGIN = 96;
export const DEFAULT_CULL_MARGIN = CULL_MARGIN;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Public-contract hardening: error text never stringifies a value without a
// guard (throwing toString/valueOf/Symbol.toPrimitive must not leak the raw
// coercion error), unreadable property access fails closed as TypeError, and
// -0 is normalized to +0 so margins/bounds/slot ids are canonical.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function safeLabel(label, fallback) {
  try {
    const text = String(label);
    return text === '' ? fallback : text;
  } catch {
    return fallback;
  }
}

function failClosedTypeError(err, label) {
  if (err instanceof TypeError || err instanceof RangeError) return err;
  let detail;
  try {
    detail = err && err.message !== undefined ? String(err.message) : describeValue(err);
  } catch {
    detail = describeValue(err);
  }
  return new TypeError(`${label}: unreadable value (${detail})`);
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function readRectParts(input, label) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length !== 4) throw new RangeError(`${label}: rect array must have length 4`);
    const [x, y, w, h] = input;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: rect values must be finite numbers`);
    const x1 = x + w;
    const y1 = y + h;
    if (!isFiniteNumber(x1) || !isFiniteNumber(y1)) throw new RangeError(`${label}: rect values must be finite numbers`);
    return [x, y, x1, y1];
  }
  if (input && typeof input === 'object') {
    if (input.x0 !== undefined || input.x1 !== undefined) {
      const { x0, y0, x1, y1 } = input;
      if (![x0, y0, x1, y1].every(isFiniteNumber)) throw new RangeError(`${label}: rect x0/y0/x1/y1 must be finite numbers`);
      return [x0, y0, x1, y1];
    }
    const x = input.x !== undefined ? input.x : (input.left !== undefined ? input.left : 0);
    const y = input.y !== undefined ? input.y : (input.top !== undefined ? input.top : 0);
    const w = input.width !== undefined ? input.width : input.w;
    const h = input.height !== undefined ? input.height : input.h;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: rect x/y/width/height must be finite numbers`);
    const x1 = x + w;
    const y1 = y + h;
    if (!isFiniteNumber(x1) || !isFiniteNumber(y1)) throw new RangeError(`${label}: rect x/y/width/height must be finite numbers`);
    return [x, y, x1, y1];
  }
  throw new TypeError(`${label}: unsupported rect shape`);
}

export function normalizeRect(rect, label = 'rect') {
  const safeLbl = safeLabel(label, 'rect');
  let parts;
  try {
    parts = readRectParts(rect, safeLbl);
  } catch (err) {
    throw failClosedTypeError(err, safeLbl);
  }
  const [ax, ay, bx, by] = parts;
  const x0 = normalizeZero(Math.min(ax, bx));
  const y0 = normalizeZero(Math.min(ay, by));
  const x1 = normalizeZero(Math.max(ax, bx));
  const y1 = normalizeZero(Math.max(ay, by));
  return Object.freeze({
    x0,
    y0,
    x1,
    y1,
    width: normalizeZero(x1 - x0),
    height: normalizeZero(y1 - y0),
  });
}

export function normalizeViewport(viewport, label = 'viewport') {
  const safeLbl = safeLabel(label, 'viewport');
  try {
    if (viewport === null || viewport === undefined) throw new TypeError(`${safeLbl}: viewport is required`);
    if (Array.isArray(viewport) || ArrayBuffer.isView(viewport)) {
      return normalizeRect(viewport, safeLbl);
    }
    if (typeof viewport !== 'object') throw new TypeError(`${safeLbl}: unsupported viewport shape`);
    if (viewport.x0 !== undefined || viewport.x1 !== undefined) {
      return normalizeRect(viewport, safeLbl);
    }
    if (viewport.width === undefined && viewport.w === undefined && viewport.height === undefined && viewport.h === undefined) {
      throw new TypeError(`${safeLbl}: viewport requires x0/y0/x1/y1 or width/height`);
    }
    const x = viewport.x !== undefined ? viewport.x : (viewport.left !== undefined ? viewport.left : 0);
    const y = viewport.y !== undefined ? viewport.y : (viewport.top !== undefined ? viewport.top : 0);
    const w = viewport.width !== undefined ? viewport.width : viewport.w;
    const h = viewport.height !== undefined ? viewport.height : viewport.h;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${safeLbl}: viewport x/y/width/height must be finite numbers`);
    if (w < 0 || h < 0) throw new RangeError(`${safeLbl}: viewport width/height must be non-negative`);
    const x1 = x + w;
    const y1 = y + h;
    if (!isFiniteNumber(x1) || !isFiniteNumber(y1)) throw new RangeError(`${safeLbl}: rect x0/y0/x1/y1 must be finite numbers`);
    return normalizeRect({ x0: x, y0: y, x1, y1 }, safeLbl);
  } catch (err) {
    throw failClosedTypeError(err, safeLbl);
  }
}

export function validateCullMargin(cullMargin) {
  if (cullMargin === undefined || cullMargin === null) return DEFAULT_CULL_MARGIN;
  if (!isFiniteNumber(cullMargin) || cullMargin < 0) {
    throw new RangeError(`cullMargin: expected finite number >= 0, got ${describeValue(cullMargin)}`);
  }
  return normalizeZero(cullMargin);
}

export function isRectVisible(rect, viewport, cullMargin = DEFAULT_CULL_MARGIN) {
  const r = normalizeRect(rect, 'rect');
  const v = normalizeViewport(viewport);
  const margin = validateCullMargin(cullMargin);
  const x0 = r.x0 - margin;
  const y0 = r.y0 - margin;
  const x1 = r.x1 + margin;
  const y1 = r.y1 + margin;
  return x0 <= v.x1 && x1 >= v.x0 && y0 <= v.y1 && y1 >= v.y0;
}

function readAffine(value) {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return null;
  if (value.length < 6) return null;
  const out = [];
  for (let i = 0; i < 6; i += 1) {
    if (!isFiniteNumber(value[i])) return null;
    out.push(value[i]);
  }
  return out;
}

function readOrigin(value) {
  if (value === undefined || value === null) return [0, 0];
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length < 2) return null;
  if (!isFiniteNumber(value[0]) || !isFiniteNumber(value[1])) return null;
  return [value[0], value[1]];
}

function itemAffine(item) {
  if (item.world !== undefined && item.world !== null) {
    const matrix = readAffine(item.world);
    if (!matrix) return { invalid: true };
    return { matrix, origin: [0, 0] };
  }
  if (item.transform && typeof item.transform === 'object' && item.transform.matrix !== undefined && item.transform.matrix !== null) {
    const matrix = readAffine(item.transform.matrix);
    const origin = readOrigin(item.transform.origin);
    if (!matrix || !origin) return { invalid: true };
    return { matrix, origin };
  }
  return { matrix: null, origin: null };
}

function transformBoxAabb(box, matrix, origin) {
  const [a, b, c, d, e, f] = matrix;
  const [ox, oy] = origin;
  const corners = [
    [box.x0, box.y0],
    [box.x1, box.y0],
    [box.x0, box.y1],
    [box.x1, box.y1],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    const lx = x - ox;
    const ly = y - oy;
    const tx = a * lx + c * ly + e + ox;
    const ty = b * lx + d * ly + f + oy;
    if (!isFiniteNumber(tx) || !isFiniteNumber(ty)) return null;
    if (tx < minX) minX = tx;
    if (ty < minY) minY = ty;
    if (tx > maxX) maxX = tx;
    if (ty > maxY) maxY = ty;
  }
  return Object.freeze({
    x0: normalizeZero(minX),
    y0: normalizeZero(minY),
    x1: normalizeZero(maxX),
    y1: normalizeZero(maxY),
    width: normalizeZero(maxX - minX),
    height: normalizeZero(maxY - minY),
  });
}

function tryReadItemRect(item) {
  if (!item || typeof item !== 'object') return null;
  let hasRect;
  let raw;
  try {
    hasRect = item.rect !== undefined && item.rect !== null;
    raw = hasRect ? item.rect : item.geometry;
  } catch {
    return null;
  }
  if (raw === undefined || raw === null) return null;
  try {
    const base = normalizeRect(raw, 'item.rect');
    if (hasRect) return base;
    const affine = itemAffine(item);
    if (affine.invalid) return null;
    if (!affine.matrix) return base;
    return transformBoxAabb(base, affine.matrix, affine.origin);
  } catch {
    return null;
  }
}

function tryReadClipRect(item) {
  try {
    if (!item || typeof item !== 'object') return null;
    const direct = item.clipRect !== undefined ? item.clipRect : item.clip;
    if (direct !== undefined && direct !== null) {
      try {
        return normalizeRect(direct, 'item.clipRect');
      } catch {
        return null;
      }
    }
    const chain = item.clipChain !== undefined ? item.clipChain
      : (item.clips !== undefined ? item.clips : item.clipSet);
    if (Array.isArray(chain) || ArrayBuffer.isView(chain)) {
      if (chain.length === 0) return null;
      const first = chain[0];
      if (!first || typeof first !== 'object') return null;
      const rectRaw = first.rect !== undefined ? first.rect : first.geometry;
      if (rectRaw === undefined || rectRaw === null) return null;
      try {
        return normalizeRect(rectRaw, 'item.clipChain[0].rect');
      } catch {
        return null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function itemMayPaintOutsideRect(item) {
  try {
    return item.paintOutsideRect === true
      || item.drawsOutsideBox === true
      || item.overflowVisible === true;
  } catch {
    return true;
  }
}

function readOptsField(optsObj, key, label) {
  try {
    return optsObj[key];
  } catch (err) {
    throw failClosedTypeError(err, label);
  }
}

function requireOptsObject(opts, label) {
  if (opts === undefined) return {};
  if (opts === null) return {};
  if (typeof opts !== 'object') throw new TypeError(`${label}: opts must be an object`);
  return opts;
}

function readItemId(item, index) {
  try {
    const value = item.id;
    return value === undefined ? null : (typeof value === 'number' ? normalizeZero(value) : value);
  } catch (err) {
    throw failClosedTypeError(err, `cullItemsByViewport: items[${index}].id`);
  }
}

function readItemSlotId(item, index) {
  try {
    const value = item.slotId;
    return value === undefined ? null : (typeof value === 'number' ? normalizeZero(value) : value);
  } catch (err) {
    throw failClosedTypeError(err, `cullItemsByViewport: items[${index}].slotId`);
  }
}

export function cullItemsByViewport(items, viewport, opts = {}) {
  try {
    if (!Array.isArray(items)) throw new TypeError('cullItemsByViewport: items must be an array');
  } catch (err) {
    throw failClosedTypeError(err, 'cullItemsByViewport: items');
  }
  let itemsLength;
  try {
    itemsLength = items.length;
  } catch (err) {
    throw failClosedTypeError(err, 'cullItemsByViewport: items.length');
  }
  const normalizedViewport = normalizeViewport(viewport);
  const optsObj = requireOptsObject(opts, 'cullItemsByViewport');
  const requestedMargin = readOptsField(optsObj, 'cullMargin', 'cullItemsByViewport: opts.cullMargin');
  const marginAlias = requestedMargin !== undefined && requestedMargin !== null
    ? requestedMargin
    : readOptsField(optsObj, 'margin', 'cullItemsByViewport: opts.margin');
  const cullMargin = validateCullMargin(marginAlias);
  const clipAware = readOptsField(optsObj, 'clipAware', 'cullItemsByViewport: opts.clipAware') === true;

  const visible = [];
  const culled = [];
  let unboundedCount = 0;
  let zeroAreaCount = 0;

  for (let index = 0; index < itemsLength; index += 1) {
    let item;
    try {
      item = items[index];
    } catch (err) {
      throw failClosedTypeError(err, `cullItemsByViewport: items[${index}]`);
    }
    if (!item || typeof item !== 'object') {
      throw new TypeError(`cullItemsByViewport: items[${index}] must be an object`);
    }
    let isHidden;
    try {
      // Hidden vocabularies (must match order.mjs buildDrawPlan / isItemHiddenForPaint):
      // each vocabulary is evaluated independently (OR semantics) — a present-but-shown
      // vocabulary (e.g. visibility:'visible') must never mask another hiding one
      // (opacity:0 / display:'none').
      isHidden = item.visible === false;
      if (!isHidden && typeof item.visibility === 'string') {
        const v = item.visibility.trim().toLowerCase();
        isHidden = v === 'hidden' || v === 'collapse';
      }
      if (!isHidden && typeof item.opacity === 'number' && Number.isFinite(item.opacity) && item.opacity === 0) isHidden = true;
      if (!isHidden && typeof item.display === 'string' && item.display.trim().toLowerCase() === 'none') isHidden = true;
    } catch (err) {
      throw failClosedTypeError(err, `cullItemsByViewport: items[${index}].visible`);
    }
    if (isHidden) {
      culled.push({
        item,
        id: readItemId(item, index),
        slotId: readItemSlotId(item, index),
        reason: 'hidden',
      });
      continue;
    }
    const r = tryReadItemRect(item);
    if (r === null) {
      unboundedCount += 1;
      visible.push(item);
      continue;
    }
    if (clipAware && !itemMayPaintOutsideRect(item)) {
      const clip = tryReadClipRect(item);
      let effective = r;
      if (clip) {
        const ix0 = Math.max(r.x0, clip.x0);
        const iy0 = Math.max(r.y0, clip.y0);
        const ix1 = Math.min(r.x1, clip.x1);
        const iy1 = Math.min(r.y1, clip.y1);
        effective = { x0: ix0, y0: iy0, x1: ix1, y1: iy1, width: ix1 - ix0, height: iy1 - iy0 };
      }
      if (effective.width <= 0 || effective.height <= 0) {
        zeroAreaCount += 1;
        culled.push({
          item,
          id: readItemId(item, index),
          slotId: readItemSlotId(item, index),
          reason: 'zero-area',
        });
        continue;
      }
      const cx0 = effective.x0 - cullMargin;
      const cy0 = effective.y0 - cullMargin;
      const cx1 = effective.x1 + cullMargin;
      const cy1 = effective.y1 + cullMargin;
      const clipIntersects = cx0 <= normalizedViewport.x1 && cx1 >= normalizedViewport.x0
        && cy0 <= normalizedViewport.y1 && cy1 >= normalizedViewport.y0;
      if (clipIntersects) visible.push(item);
      else {
        culled.push({
          item,
          id: readItemId(item, index),
          slotId: readItemSlotId(item, index),
          reason: 'outside-viewport',
        });
      }
      continue;
    }
    const x0 = r.x0 - cullMargin;
    const y0 = r.y0 - cullMargin;
    const x1 = r.x1 + cullMargin;
    const y1 = r.y1 + cullMargin;
    const intersects = x0 <= normalizedViewport.x1 && x1 >= normalizedViewport.x0
      && y0 <= normalizedViewport.y1 && y1 >= normalizedViewport.y0;
    if (intersects) visible.push(item);
    else {
      culled.push({
        item,
        id: readItemId(item, index),
        slotId: readItemSlotId(item, index),
        reason: 'outside-viewport',
      });
    }
  }

  const culledSlotIds = [];
  for (const entry of culled) {
    if (entry.slotId !== null) culledSlotIds.push(entry.slotId);
  }

  return {
    visible,
    culled,
    visibleCount: visible.length,
    culledCount: culled.length,
    culledSlotIds,
    unboundedCount,
    zeroAreaCount,
    clipAware,
    cullMargin,
    viewport: normalizedViewport,
  };
}

export const filterVisibleItems = cullItemsByViewport;
export const cullByViewport = cullItemsByViewport;
