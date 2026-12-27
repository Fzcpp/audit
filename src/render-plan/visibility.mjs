// Conservative viewport culling. Items whose bounds cannot be proven outside the
// viewport (missing/invalid rect) stay visible; culled items keep their logical slot ids.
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

function readRectParts(input, label) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length !== 4) throw new RangeError(`${label}: rect array must have length 4`);
    const [x, y, w, h] = input;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: rect values must be finite numbers`);
    return [x, y, x + w, y + h];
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
    return [x, y, x + w, y + h];
  }
  throw new TypeError(`${label}: unsupported rect shape`);
}

export function normalizeRect(rect, label = 'rect') {
  const [ax, ay, bx, by] = readRectParts(rect, label);
  const x0 = Math.min(ax, bx);
  const y0 = Math.min(ay, by);
  const x1 = Math.max(ax, bx);
  const y1 = Math.max(ay, by);
  return Object.freeze({
    x0,
    y0,
    x1,
    y1,
    width: x1 - x0,
    height: y1 - y0,
  });
}

export function normalizeViewport(viewport, label = 'viewport') {
  if (viewport === null || viewport === undefined) throw new TypeError(`${label}: viewport is required`);
  if (Array.isArray(viewport) || ArrayBuffer.isView(viewport)) {
    return normalizeRect(viewport, label);
  }
  if (typeof viewport !== 'object') throw new TypeError(`${label}: unsupported viewport shape`);
  if (viewport.x0 !== undefined || viewport.x1 !== undefined) {
    return normalizeRect(viewport, label);
  }
  if (viewport.width === undefined && viewport.w === undefined && viewport.height === undefined && viewport.h === undefined) {
    throw new TypeError(`${label}: viewport requires x0/y0/x1/y1 or width/height`);
  }
  const x = viewport.x !== undefined ? viewport.x : (viewport.left !== undefined ? viewport.left : 0);
  const y = viewport.y !== undefined ? viewport.y : (viewport.top !== undefined ? viewport.top : 0);
  const w = viewport.width !== undefined ? viewport.width : viewport.w;
  const h = viewport.height !== undefined ? viewport.height : viewport.h;
  if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: viewport x/y/width/height must be finite numbers`);
  if (w < 0 || h < 0) throw new RangeError(`${label}: viewport width/height must be non-negative`);
  return normalizeRect({ x0: x, y0: y, x1: x + w, y1: y + h }, label);
}

export function validateCullMargin(cullMargin) {
  if (cullMargin === undefined || cullMargin === null) return DEFAULT_CULL_MARGIN;
  if (!isFiniteNumber(cullMargin) || cullMargin < 0) {
    throw new RangeError(`cullMargin: expected finite number >= 0, got ${String(cullMargin)}`);
  }
  return cullMargin;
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
    x0: minX,
    y0: minY,
    x1: maxX,
    y1: maxY,
    width: maxX - minX,
    height: maxY - minY,
  });
}

function tryReadItemRect(item) {
  if (!item || typeof item !== 'object') return null;
  const hasRect = item.rect !== undefined && item.rect !== null;
  const raw = hasRect ? item.rect : item.geometry;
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

export function cullItemsByViewport(items, viewport, opts = {}) {
  if (!Array.isArray(items)) throw new TypeError('cullItemsByViewport: items must be an array');
  const normalizedViewport = normalizeViewport(viewport);
  const optsObj = opts && typeof opts === 'object' ? opts : {};
  const cullMargin = validateCullMargin(optsObj.cullMargin !== undefined ? optsObj.cullMargin : optsObj.margin);
  const clipAware = optsObj.clipAware === true;

  const visible = [];
  const culled = [];
  let unboundedCount = 0;
  let zeroAreaCount = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || typeof item !== 'object') {
      throw new TypeError(`cullItemsByViewport: items[${index}] must be an object`);
    }
    if (item.visible === false) {
      culled.push({
        item,
        id: item.id !== undefined ? item.id : null,
        slotId: item.slotId !== undefined ? item.slotId : null,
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
          id: item.id !== undefined ? item.id : null,
          slotId: item.slotId !== undefined ? item.slotId : null,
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
          id: item.id !== undefined ? item.id : null,
          slotId: item.slotId !== undefined ? item.slotId : null,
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
        id: item.id !== undefined ? item.id : null,
        slotId: item.slotId !== undefined ? item.slotId : null,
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
