// Glyph atlas dirty-region coalescing and batched texture upload helpers.
// Pure JS, host-agnostic: no node: imports, no DOM globals.

export const ATLAS_DIRTY_DEFAULTS = Object.freeze({
  maxRects: 4,
  unionAreaRatio: 1.5,
});

const MAX_TRACKED_RECTS = 64;

function clampInt(value, lo, hi) {
  let num;
  try {
    num = Number(value);
  } catch (_err) {
    return lo;
  }
  if (!Number.isFinite(num)) return lo;
  const n = Math.floor(num);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function safeNumberOption(value, fallback) {
  if (value === undefined || value === null) return fallback;
  try {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  } catch (_err) {
    return fallback;
  }
}

function readRectFields(rect) {
  if (!rect || typeof rect !== 'object') return null;
  let x;
  let y;
  let w;
  let h;
  try {
    x = Number(rect.x);
    y = Number(rect.y);
    w = rect.w !== undefined ? Number(rect.w) : (rect.width !== undefined ? Number(rect.width) : NaN);
    h = rect.h !== undefined ? Number(rect.h) : (rect.height !== undefined ? Number(rect.height) : NaN);
  } catch (_err) {
    return null;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (x < 0) {
    w += x;
    x = 0;
  }
  if (y < 0) {
    h += y;
    y = 0;
  }
  // Integer bounds must come from the span ends (floor left/top,
  // ceil right/bottom), not from ceil-ing the size: a fractional origin
  // loses the fractional part of the far edge (e.g. x=1.9,w=10.2 ends at
  // 12.1 and touches pixel column 12, but floor(x)+ceil(w) = 1+11 = 12
  // exclusive leaves column 12 dirty-but-never-uploaded).
  return { x: Math.floor(x), y: Math.floor(y), w: Math.ceil(x + w) - Math.floor(x), h: Math.ceil(y + h) - Math.floor(y) };
}

export function normalizeDirtyRect(rect, atlasWidth, atlasHeight) {
  const maxW = clampInt(Number(atlasWidth), 0, 0x7fffffff);
  const maxH = clampInt(Number(atlasHeight), 0, 0x7fffffff);
  const r = readRectFields(rect);
  if (!r || maxW <= 0 || maxH <= 0) return null;
  const x = clampInt(r.x, 0, maxW);
  const y = clampInt(r.y, 0, maxH);
  const right = clampInt(r.x + r.w, 0, maxW);
  const bottom = clampInt(r.y + r.h, 0, maxH);
  const w = right - x;
  const h = bottom - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h, width: w, height: h };
}

function rectArea(r) {
  return r.w * r.h;
}

function unionRect(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  const w = right - x;
  const h = bottom - y;
  return { x, y, w, h, width: w, height: h };
}

function unionArea(a, b) {
  const w = Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x);
  const h = Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y);
  return w * h;
}

function unionAreaRatioOf(a, b) {
  // M85 R3: inline union area — no bounding-box object allocation per pair
  // in the coalesce fold (the result is identical).
  const sumArea = rectArea(a) + rectArea(b);
  return sumArea > 0 ? unionArea(a, b) / sumArea : Infinity;
}

function rectsTouchOrOverlap(a, b, gap = 0) {
  return a.x <= b.x + b.w + gap
    && b.x <= a.x + a.w + gap
    && a.y <= b.y + b.h + gap
    && b.y <= a.y + a.h + gap;
}

// Waste-free adjacency only: rects that overlap, are edge-adjacent over a
// shared segment, or are contained merge into their bounding box without
// uploading clean pixels. Corner-only contact fails this check (the
// bounding box would be mostly clean quadrant pixels) and falls through
// to the union-area-ratio rule in coalesceDirtyRects.
function rectsOverlapOrShareEdge(a, b) {
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return (overlapX > 0 && overlapY >= 0) || (overlapY > 0 && overlapX >= 0);
}

function edgeDistance(a, b) {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
  return dx * dx + dy * dy;
}

// Merges dirty rects `{x, y, w|width, h|height}` intersected to atlas bounds:
// - drops zero-area / out-of-bounds rects;
// - merges overlapping / touching rects whose union area <= ratio (default 1.5) x sum of areas;
// - when more than `maxRects` (default 4) remain, greedily merges the pair with the
//   smallest extra-area cost (closest / tightest bounding box) until count <= maxRects.
export function coalesceDirtyRects(rects, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const readOpt = (key) => {
    try {
      return opts[key];
    } catch (_err) {
      return undefined;
    }
  };
  const rawW = readOpt('width') !== undefined ? readOpt('width') : readOpt('atlasWidth');
  const rawH = readOpt('height') !== undefined ? readOpt('height') : readOpt('atlasHeight');
  const atlasWidth = rawW !== undefined ? rawW : 0x7fffffff;
  const atlasHeight = rawH !== undefined ? rawH : 0x7fffffff;
  const maxRectsNum = safeNumberOption(readOpt('maxRects'), ATLAS_DIRTY_DEFAULTS.maxRects);
  const maxRects = Number.isInteger(maxRectsNum) && maxRectsNum >= 1 ? maxRectsNum : ATLAS_DIRTY_DEFAULTS.maxRects;
  const ratioNum = safeNumberOption(readOpt('unionAreaRatio'), ATLAS_DIRTY_DEFAULTS.unionAreaRatio);
  const ratio = ratioNum > 0 ? ratioNum : ATLAS_DIRTY_DEFAULTS.unionAreaRatio;

  const list = [];
  try {
    if (Array.isArray(rects)) {
      for (const item of rects) {
        const n = normalizeDirtyRect(item, atlasWidth, atlasHeight);
        if (n) list.push(n);
      }
    }
  } catch (_listError) {
    // Hostile proxy array: keep whatever items were safely normalized so far.
  }

  // Pass 1: absorb rects into an existing rect whenever they are contained or
  // their merged bounding box costs <= ratio of the summed areas.
  const merged = [];
  for (const item of list) {
    let current = item;
    let i = 0;
    while (i < merged.length) {
      const other = merged[i];
      if (rectsOverlapOrShareEdge(current, other) || unionAreaRatioOf(current, other) <= ratio) {
        current = unionRect(current, other);
        merged.splice(i, 1);
        i = 0;
        continue;
      }
      i += 1;
    }
    merged.push(current);
  }

  // Bound memory under pathological many-tiny-scattered-glyphs input by
  // folding extra rects into their nearest neighbor until <= maxRects.
  // M85 R3: cache per-rect areas and compute union areas inline (no
  // bounding-box allocation per candidate pair); pair scan order and
  // strict-< tie-breaking are unchanged, so the chosen merges (and the
  // resulting rects) are identical.
  const mergedAreas = merged.map(rectArea);
  while (merged.length > maxRects) {
    let bestI = 0;
    let bestJ = 1;
    let bestCost = Infinity;
    for (let i = 0; i < merged.length; i += 1) {
      const a = merged[i];
      const aRight = a.x + a.w;
      const aBottom = a.y + a.h;
      for (let j = i + 1; j < merged.length; j += 1) {
        const b = merged[j];
        const unionW = Math.max(aRight, b.x + b.w) - Math.min(a.x, b.x);
        const unionH = Math.max(aBottom, b.y + b.h) - Math.min(a.y, b.y);
        const uArea = unionW * unionH;
        const extraArea = uArea - mergedAreas[i] - mergedAreas[j];
        const cost = extraArea >= 0
          ? extraArea
          : edgeDistance(a, b) + uArea * 1e-3;
        if (cost < bestCost) {
          bestCost = cost;
          bestI = i;
          bestJ = j;
        }
      }
    }
    const combined = unionRect(merged[bestI], merged[bestJ]);
    merged.splice(bestJ, 1);
    mergedAreas.splice(bestJ, 1);
    merged[bestI] = combined;
    mergedAreas[bestI] = combined.w * combined.h;
  }

  return merged.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h, width: r.w, height: r.h }));
}

export function extractTightlyPackedSubRect(pixels, atlasWidth, rect, bytesPerPixel = 1) {
  const bpp = Number.isInteger(bytesPerPixel) && bytesPerPixel > 0 ? bytesPerPixel : 1;
  const width = Math.floor(atlasWidth);
  if (!pixels || !Number.isInteger(width) || width <= 0 || !rect || typeof rect !== 'object') return null;
  const x = Math.floor(Number(rect.x));
  const y = Math.floor(Number(rect.y));
  const w = Math.floor(Number(rect.w !== undefined ? rect.w : rect.width));
  const h = Math.floor(Number(rect.h !== undefined ? rect.h : rect.height));
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h)) return null;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width) return null;
  const out = new Uint8Array(w * h * bpp);
  const rowBytes = w * bpp;
  const srcStride = width * bpp;
  for (let row = 0; row < h; row += 1) {
    const srcStart = (y + row) * srcStride + x * bpp;
    if (srcStart < 0 || srcStart + rowBytes > pixels.length) return null;
    out.set(pixels.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
  }
  return out;
}

export function createAtlasUploadBatcher(options = {}) {
  // M23: peek()/consume() share a cached coalesced snapshot per key (rebuilt
  // on the next mark after invalidation) and hasAnyPending() probes without
  // allocating a key list; callers still receive cloned rect objects so a
  // mutated snapshot can never corrupt pending state.
  const opts = options && typeof options === 'object' ? options : {};
  const maxRectsRaw = Number(opts.maxRects);
  const maxRects = Number.isInteger(maxRectsRaw) && maxRectsRaw >= 1 ? maxRectsRaw : ATLAS_DIRTY_DEFAULTS.maxRects;
  const ratioRaw = Number(opts.unionAreaRatio);
  const unionAreaRatio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? ratioRaw : ATLAS_DIRTY_DEFAULTS.unionAreaRatio;

  // state per tracked object (texId or page key): { rects: [], full: boolean, merged: rects|null }
  // `merged` caches the coalesced snapshot for the pending rects; it is
  // invalidated on every markDirty/markFull/restore so repeated peek() calls
  // and the peek()+consume() pair in one flush coalesce only once.
  const states = new Map();
  const owners = new Map();

  function stateFor(key) {
    let s = states.get(key);
    if (!s) {
      s = { rects: [], full: false, merged: null };
      states.set(key, s);
    }
    return s;
  }

  function mergeOwner(key, owner) {
    if (!owner || typeof owner !== 'object') return;
    const keys = Object.keys(owner);
    if (keys.length === 0) return;
    let existing = owners.get(key);
    if (!existing) {
      existing = {};
      owners.set(key, existing);
    }
    for (const name of keys) {
      if (name === '__proto__') {
        Object.defineProperty(existing, name, {
          value: owner[name], enumerable: true, writable: true, configurable: true,
        });
      } else {
        existing[name] = owner[name];
      }
    }
  }

  function mergedRectsFor(key, s) {
    if (s.merged !== null) return s.merged;
    const meta = owners.get(key) || {};
    const width = meta.width !== undefined ? Number(meta.width) : undefined;
    const height = meta.height !== undefined ? Number(meta.height) : undefined;
    s.merged = coalesceDirtyRects(s.rects, { width, height, maxRects, unionAreaRatio });
    return s.merged;
  }

  function cloneRects(rects) {
    const out = new Array(rects.length);
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      out[i] = { x: r.x, y: r.y, w: r.w, h: r.h, width: r.width, height: r.height };
    }
    return out;
  }

  function markDirty(key, rect, meta = {}) {
    if (key === undefined || key === null) return false;
    const owner = meta && typeof meta === 'object' ? meta : {};
    mergeOwner(key, owner);
    const width = owner.width !== undefined ? Number(owner.width) : (owner.atlasWidth !== undefined ? Number(owner.atlasWidth) : undefined);
    const height = owner.height !== undefined ? Number(owner.height) : (owner.atlasHeight !== undefined ? Number(owner.atlasHeight) : undefined);
    const s = stateFor(key);
    // P2-1: mergeOwner may have changed this key's width/height even when
    // the rect below fails normalization — peek() re-derives bounds from the
    // owner map, so any cached snapshot coalesced under the old bounds must
    // be dropped here unconditionally (a failed mark then only forces one
    // re-coalesce on the next peek, matching the pre-cache semantics).
    s.merged = null;
    if (s.full) return true;
    if (rect === undefined || rect === null || owner.full === true) {
      s.full = true;
      s.rects.length = 0;
      s.merged = null;
      return true;
    }
    const n = normalizeDirtyRect(rect, width !== undefined ? width : 0x7fffffff, height !== undefined ? height : 0x7fffffff);
    if (!n) return false;
    s.rects.push(n);
    s.merged = null;
    if (s.rects.length > MAX_TRACKED_RECTS) {
      s.rects = coalesceDirtyRects(s.rects, { width, height, maxRects, unionAreaRatio });
    }
    return true;
  }

  function markFull(key, meta = {}) {
    return markDirty(key, null, { ...meta, full: true });
  }

  function clear(key) {
    if (key === undefined) {
      states.clear();
      owners.clear();
      return;
    }
    states.delete(key);
    owners.delete(key);
  }

  function peek(key) {
    const s = states.get(key);
    if (!s) return { full: false, rects: [] };
    return {
      full: s.full,
      rects: s.full ? [] : cloneRects(mergedRectsFor(key, s)),
    };
  }

  function hasPending(key) {
    const s = states.get(key);
    return Boolean(s && (s.full || s.rects.length > 0));
  }

  function hasAnyPending() {
    for (const s of states.values()) {
      if (s.full || s.rects.length > 0) return true;
    }
    return false;
  }

  function pendingKeys() {
    const out = [];
    for (const key of states.keys()) {
      if (hasPending(key)) out.push(key);
    }
    return out;
  }

  function consume(key) {
    const s = states.get(key);
    if (!s) return { full: false, rects: [] };
    const snapshot = {
      full: s.full,
      rects: s.full ? [] : cloneRects(mergedRectsFor(key, s)),
    };
    states.delete(key);
    return snapshot;
  }

  // M1037: failure-atomic consume. Callers that upload from a peek snapshot
  // must clear pending state ONLY after every texSubImage2D succeeds; on
  // failure they re-mark the peeked rects (not a blunt full page) so a retry
  // re-uploads exactly the unsent pixels. restore() puts unconsumed snapshot
  // rects back (merged with anything dirtied meanwhile) without dropping
  // entries dirtied during the failed upload attempt.
  function restore(key, snapshot) {
    if (key === undefined || key === null || !snapshot) return false;
    if (snapshot.full === true) {
      markFull(key, {});
      return true;
    }
    const rects = Array.isArray(snapshot.rects) ? snapshot.rects : [];
    let restored = false;
    for (const r of rects) {
      if (markDirty(key, r, {})) restored = true;
    }
    // Empty snapshot: still ensure an (empty) state exists so pendingKeys /
    // hasPending stay consistent for callers that restore after a no-op peek.
    if (!restored) stateFor(key);
    return true;
  }

  return {
    maxRects,
    unionAreaRatio,
    markDirty,
    markFull,
    clear,
    peek,
    consume,
    restore,
    hasPending,
    hasAnyPending,
    pendingKeys,
  };
}
