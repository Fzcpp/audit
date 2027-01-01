/**
 * Pure post-plan anomaly scanner for AIR render plans.
 *
 * `scanRenderPlanAnomalies(plan, options = {})` inspects the `plan.items`
 * emitted by the unified-core render-plan kernel (`render-plan-core.mjs`; GLYPH items carry
 * `kind: RENDER_KIND.GLYPH` = 5 with `rect: [x, y, w, h]`, `color` RGBA,
 * `opacity`, `nodeId` and the run `text`; placeholder pseudo labels are BOX
 * items with `text` + `placeholder: true`) and reports paint anomalies that
 * games have shipped silently: label/value text painted on top of each
 * other, the same background label row painted several times over itself,
 * and non-finite or zero-size geometry handed to the GPU.
 *
 * Checks:
 *   - `TEXT_OVERLAP`: line boxes (see clustering below) owned by different
 *     nodes (or anonymous when no owner metadata exists) whose rects
 *     intersect with `intersectionArea / min(areaA, areaB)` > threshold
 *     (default 0.35) while both carry effective alpha > minAlpha (default
 *     0.2). A pair declared ancestor/descendant via `parentId` /
 *     `parentNodeId` / `ownerId` metadata on the items, or via the
 *     `options.parentOf` map (owner id -> parent owner id), is not flagged.
 *   - `DUPLICATE_TEXT`: the same normalized (trimmed, whitespace-collapsed,
 *     lower-cased) non-empty string painted at >= 3 overlapping positions.
 *     Scans line boxes and `plan.textRuns`; rows at distinct y positions are
 *     legitimate lists and never group.
 *   - `NON_FINITE_GEOMETRY`: NaN/Infinity in an item's `rect`, `bounds`,
 *     `matrix` (all 6 coeffs when present), `clipRect` (only real w/h
 *     clips; the `[0, 0, -1, 0]` no-clip sentinel is fine) or scalar
 *     position/size carriers (`x`/`y`/`w`/`h`/`width`/`height`/`left`/`top`).
 *     `radius`/`color`/`extra`/UV slots are shader parameters, not geometry,
 *     and are not scanned.
 *   - `ZERO_SIZE_PAINT`: a visible (effective alpha > 0) item with a finite
 *     rect whose width === 0 or height === 0, where the item is a non-empty
 *     paint (text-carrying, TEXTURE_QUAD/GLYPH or a BOX with a visible fill,
 *     border or shadow). BACKDROP_BLUR / LAYER_QUAD composite inputs and
 *     other transparent plumbing items are exempt.
 *
 * Clustering: consecutive GLYPH items (same `nodeId`, same exact run text,
 * vertically overlapping, non-decreasing x) merge into one line box before
 * the overlap comparison, so a legit multi-glyph line — whose neighbouring
 * glyph rects may overhang each other under italic/kern advances — never
 * flags itself. GLYPH items whose run text is missing each stand alone.
 * Non-consecutive glyphs of the same run (interleaved with other paint)
 * stay separate, matching the "consecutive" paint-order contract.
 *
 * Options (all optional; malformed values fall back to defaults):
 *   - `overlapRatioThreshold` (alias `overlapThreshold`): ratio in (0, 1],
 *     default 0.35.
 *   - `minAlpha` (alias `alphaThreshold`): effective-alpha floor, default 0.2.
 *     Effective alpha follows the air-render/batch.mjs plan-shape contract:
 *     plan-shaped items (`role` + `extra` + array `rect`) already carry the
 *     accumulated opacity premultiplied into `color[3]`, so their alpha is
 *     `clamp01(color[3])` alone; non-plan items use
 *     `clamp01(color[3]) * clamp01(opacity)`. A cluster's alpha is the max
 *     over its items.
 *   - `duplicateMinCount`: copies needed for DUPLICATE_TEXT, default 3.
 *   - `maxAnomaliesPerCode`: TEXT_OVERLAP emission cap, default 100; past the
 *     cap one `TEXT_OVERLAP_TRUNCATED` marker is appended instead of the
 *     remaining pair anomalies, so pathological plans stay bounded.
 *   - `parentOf`: Map or plain object mapping owner id -> parent owner id,
 *     for suppression of declared ancestor/descendant overlaps.
 *
 * Pure: never mutates the plan, allocates fresh result objects, and never
 * throws — malformed plans/items simply yield fewer (or no) candidates.
 * Returns `{ ok, anomalies }` where `ok === (anomalies.length === 0)` and
 * every anomaly is `{ code, detail, indices }`. `indices` are positions in
 * `plan.items` (for textRuns-sourced duplicates, the reported
 * `instanceIndex`); empty when no item index can be attributed.
 */
import { RENDER_KIND } from '../air-contracts/instance-layout.mjs';

export const ANOMALY_CODES = Object.freeze({
  TEXT_OVERLAP: 'TEXT_OVERLAP',
  TEXT_OVERLAP_TRUNCATED: 'TEXT_OVERLAP_TRUNCATED',
  DUPLICATE_TEXT: 'DUPLICATE_TEXT',
  NON_FINITE_GEOMETRY: 'NON_FINITE_GEOMETRY',
  ZERO_SIZE_PAINT: 'ZERO_SIZE_PAINT',
});

const DEFAULT_OVERLAP_RATIO = 0.35;
const DEFAULT_MIN_ALPHA = 0.2;
const DEFAULT_DUPLICATE_MIN_COUNT = 3;
// Per-code emission cap for the overlap scan: a pathological plan (e.g. a
// runaway repeated-label bug painting thousands of copies over one spot)
// must not make the scanner itself hang/OOM emitting O(n^2) pair anomalies.
const DEFAULT_MAX_ANOMALIES_PER_CODE = 100;

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function readField(holder, key) {
  try {
    return holder !== null && holder !== undefined ? holder[key] : undefined;
  } catch (_readError) {
    return undefined;
  }
}

function readFinite(holder, key) {
  const value = readField(holder, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionNumber(options, keys, fallback, { min, max }) {
  for (const key of keys) {
    const value = readField(options, key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) {
      return value;
    }
  }
  return fallback;
}

function optionCount(options, keys, fallback) {
  for (const key of keys) {
    const value = readField(options, key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 2) {
      return Math.floor(value);
    }
  }
  return fallback;
}

// Owner identity: explicit `nodeId` wins; `ownerId` only counts when it is a
// defined non-negative id, so the -1 "no node" sentinel never groups items.
function ownerOf(item) {
  const candidates = [
    readField(item, 'nodeId'),
    readField(item, 'ownerId'),
    readField(item, 'owner'),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
    if (typeof candidate === 'string' && candidate !== '') return candidate;
    if (candidate !== null && typeof candidate === 'object') {
      const nested = ownerOf(candidate);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function parentOfItem(item) {
  const candidates = [
    readField(item, 'parentId'),
    readField(item, 'parentNodeId'),
    readField(item, 'parentNode'),
    readField(item, 'parent'),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) return candidate;
    if (candidate !== null && typeof candidate === 'object') {
      const nested = ownerOf(candidate);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function resolveOptions(options) {
  const source = options !== null && typeof options === 'object' ? options : {};
  let parentMap = null;
  try {
    const provided = readField(source, 'parentOf');
    if (provided instanceof Map) parentMap = provided;
    else if (provided !== null && typeof provided === 'object') {
      parentMap = new Map(Object.entries(provided));
    }
  } catch (_parentError) {
    parentMap = null;
  }
  return {
    overlapRatioThreshold: optionNumber(
      source, ['overlapRatioThreshold', 'overlapThreshold'], DEFAULT_OVERLAP_RATIO, { min: 0, max: 1 },
    ),
    minAlpha: optionNumber(
      source, ['minAlpha', 'alphaThreshold'], DEFAULT_MIN_ALPHA, { min: 0, max: 1 },
    ),
    duplicateMinCount: optionCount(source, ['duplicateMinCount'], DEFAULT_DUPLICATE_MIN_COUNT),
    maxAnomaliesPerCode: optionCount(source, ['maxAnomaliesPerCode'], DEFAULT_MAX_ANOMALIES_PER_CODE),
    parentMap,
  };
}

// M520 plan-shape detection, mirroring air-render/batch.mjs: an item is
// plan-shaped when it owns `role` and `extra` and carries an array `rect`.
// For plan-shaped items render-plan has ALREADY multiplied the accumulated
// opacity into color[3] (and stored it separately in item.opacity), so the
// bare color alpha is the painted alpha — re-multiplying would square the
// opacity factor and hide faint-but-visible text under translucent
// ancestors. Non-plan items keep the color*opacity product.
function isPlanShaped(item) {
  try {
    if (item === null || typeof item !== 'object') return false;
    const has = (key) => Object.prototype.hasOwnProperty.call(item, key);
    return has('role') && has('extra') && Array.isArray(readField(item, 'rect'));
  } catch (_shapeError) {
    return false;
  }
}

// Effective painted alpha. Plan-shaped items trust color[3] (already
// premultiplied); other items use color alpha times opacity. A missing
// color/opacity channel assumes 1 (buildRenderPlan always emits both; only
// hand-built plans may omit them, and assuming opaque is the safe side for
// an anomaly probe).
function effectiveAlpha(item) {
  let colorAlpha = 1;
  let colorAlphaKnown = false;
  try {
    const color = readField(item, 'color');
    if (Array.isArray(color) || ArrayBuffer.isView(color)) {
      if (color.length >= 4 && typeof color[3] === 'number' && Number.isFinite(color[3])) {
        colorAlpha = clamp01(color[3]);
        colorAlphaKnown = true;
      }
    } else if (color !== null && typeof color === 'object') {
      const a = color.a !== undefined ? color.a : color.alpha;
      if (typeof a === 'number' && Number.isFinite(a)) {
        colorAlpha = clamp01(a);
        colorAlphaKnown = true;
      }
    }
  } catch (_alphaError) {
    colorAlpha = 1;
  }
  if (colorAlphaKnown && isPlanShaped(item)) return colorAlpha;
  let opacity = 1;
  const rawOpacity = readField(item, 'opacity');
  if (typeof rawOpacity === 'number' && Number.isFinite(rawOpacity)) opacity = clamp01(rawOpacity);
  return colorAlpha * opacity;
}

function rectOf(item) {
  try {
    for (const key of ['rect', 'bounds']) {
      const raw = readField(item, key);
      if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
        if (raw.length < 4) continue;
        const x = Number(raw[0]);
        const y = Number(raw[1]);
        const w = Number(raw[2]);
        const h = Number(raw[3]);
        if ([x, y, w, h].every(Number.isFinite)) return { x, y, w, h };
        return null;
      }
      if (raw !== null && typeof raw === 'object') {
        const x = raw.x !== undefined ? raw.x : raw.left;
        const y = raw.y !== undefined ? raw.y : raw.top;
        const w = raw.width !== undefined ? raw.width : raw.w;
        const h = raw.height !== undefined ? raw.height : raw.h;
        if ([x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) {
          return { x, y, w, h };
        }
        return null;
      }
    }
    const x = readFinite(item, 'x');
    const y = readFinite(item, 'y');
    const wRaw = readField(item, 'width');
    const hRaw = readField(item, 'height');
    const w = typeof wRaw === 'number' && Number.isFinite(wRaw) ? wRaw : undefined;
    const h = typeof hRaw === 'number' && Number.isFinite(hRaw) ? hRaw : undefined;
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      return { x, y, w, h };
    }
  } catch (_rectError) {
    return null;
  }
  return null;
}

function isGlyphKind(kind) {
  return kind === RENDER_KIND.GLYPH || kind === 'GLYPH' || kind === 'glyph';
}

// Text-bearing items: GLYPH quads, BOX placeholders (`text` + glyph role /
// `placeholder: true`), and any other item that carries a `text` string.
function textOfItem(item) {
  const text = readField(item, 'text');
  return typeof text === 'string' ? text : null;
}

function isTextBearing(item) {
  const kind = readField(item, 'kind');
  if (isGlyphKind(kind)) return true;
  const role = readField(item, 'role');
  if (role === 'glyph' || role === 'pseudo-content' || role === 'text') return true;
  if (readField(item, 'placeholder') === true) return true;
  return textOfItem(item) !== null;
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

// Non-finite geometry carriers. `rect`/`bounds` already yielded null above
// when non-finite, so probe the raw slots again to attribute the bad item.
function hasNonFiniteGeometry(item) {
  try {
    for (const key of ['rect', 'bounds']) {
      const raw = readField(item, key);
      if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
        for (let i = 0; i < raw.length && i < 4; i++) {
          const n = Number(raw[i]);
          if (!Number.isFinite(n)) return `item.${key}[${i}] (${String(raw[i])})`;
        }
      } else if (raw !== null && typeof raw === 'object') {
        for (const sub of ['x', 'y', 'w', 'h', 'width', 'height', 'left', 'top']) {
          const value = raw[sub];
          if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
            return `item.${key}.${sub} (${String(value)})`;
          }
        }
      }
    }
    const matrix = readField(item, 'matrix');
    if (Array.isArray(matrix) || ArrayBuffer.isView(matrix)) {
      for (let i = 0; i < matrix.length && i < 6; i++) {
        const n = Number(matrix[i]);
        if (!Number.isFinite(n)) return `item.matrix[${i}] (${String(matrix[i])})`;
      }
    } else if (matrix !== null && typeof matrix === 'object') {
      for (const sub of ['a', 'b', 'c', 'd', 'tx', 'ty', 'e', 'f']) {
        const value = matrix[sub];
        if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
          return `item.matrix.${sub} (${String(value)})`;
        }
      }
    }
    const clip = readField(item, 'clipRect');
    if (Array.isArray(clip) || ArrayBuffer.isView(clip)) {
      // [0, 0, -1, 0] is the packRenderPlan no-clip sentinel, not an anomaly.
      const isSentinel = clip.length >= 4
        && Number(clip[0]) === 0 && Number(clip[1]) === 0
        && Number(clip[2]) === -1 && Number(clip[3]) === 0;
      if (!isSentinel) {
        for (let i = 0; i < clip.length && i < 4; i++) {
          const n = Number(clip[i]);
          if (!Number.isFinite(n)) return `item.clipRect[${i}] (${String(clip[i])})`;
        }
      }
    }
    for (const key of ['x', 'y', 'w', 'h', 'width', 'height', 'left', 'top']) {
      const value = readField(item, key);
      if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
        return `item.${key} (${String(value)})`;
      }
    }
  } catch (_geometryError) {
    return null;
  }
  return null;
}

function hasVisiblePaint(item, alpha) {
  if (!(alpha > 0)) return false;
  const kind = readField(item, 'kind');
  if (kind === RENDER_KIND.BACKDROP_BLUR || kind === RENDER_KIND.LAYER_QUAD
    || kind === 'BACKDROP_BLUR' || kind === 'LAYER_QUAD') {
    return false;
  }
  if (isTextBearing(item)) return true;
  if (kind === RENDER_KIND.TEXTURE_QUAD || kind === 'TEXTURE_QUAD') return true;
  if (kind === RENDER_KIND.BOX || kind === 'BOX' || kind === undefined || kind === null) {
    // A BOX only paints when its fill, its border or its shadow is visible;
    // a fully transparent box with no border/shadow is plumbing, not paint.
    const borderWidth = readField(item, 'borderWidth');
    const borderColor = readField(item, 'borderColor');
    let borderAlpha = 0;
    try {
      if (Array.isArray(borderColor) || ArrayBuffer.isView(borderColor)) {
        if (borderColor.length >= 4) borderAlpha = clamp01(Number(borderColor[3]));
      }
    } catch (_borderError) {
      borderAlpha = 0;
    }
    const hasBorder = typeof borderWidth === 'number' && borderWidth > 0 && borderAlpha > 0;
    const hasShadow = readField(item, 'shadow') !== undefined && readField(item, 'shadow') !== null;
    const hasFill = alpha > 0;
    const role = readField(item, 'role');
    if (hasFill && (role === 'background' || role === 'border' || role === 'box')) return true;
    return hasBorder || hasShadow;
  }
  return true;
}

function intersectionArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function verticallyOverlaps(a, b) {
  return Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0;
}

// Pre-candidate guard for the duplicate scan: texts at or below the anomaly
// cap pass through untouched. For a text painted more often than the cap
// (e.g. 10k list rows), only copies that share a grid cell with at least one
// other copy of the same text survive: any two intersecting rects share the
// cell covering their intersection, so shed copies provably intersect no
// sibling and can never join a duplicate group, while a genuinely stacked
// group of that same frequent text still flows to the adjacency walk below.
// Shedding is per cell, never per text: a frequent text must not hide either
// its own dense group or an unrelated text's duplicate group.
function guardDupTexts(candidates, options) {
  const limit = options.maxAnomaliesPerCode + 1;
  const counts = new Map();
  let anyOverLimit = false;
  for (const candidate of candidates) {
    const count = (counts.get(candidate.normalized) || 0) + 1;
    counts.set(candidate.normalized, count);
    if (count > limit) {
      anyOverLimit = true;
      break;
    }
  }
  if (!anyOverLimit) return candidates;
  const byText = new Map();
  for (const candidate of candidates) {
    const list = byText.get(candidate.normalized);
    if (list) list.push(candidate);
    else byText.set(candidate.normalized, [candidate]);
  }
  const keep = new Set();
  for (const list of byText.values()) {
    if (list.length <= limit) {
      for (const candidate of list) keep.add(candidate);
      continue;
    }
    const cellSize = overlapCellSize(list);
    const cellKeysOf = list.map((candidate) => {
      const keys = [];
      const cx0 = Math.floor(candidate.rect.x / cellSize);
      const cy0 = Math.floor(candidate.rect.y / cellSize);
      const cx1 = Math.floor((candidate.rect.x + candidate.rect.w) / cellSize);
      const cy1 = Math.floor((candidate.rect.y + candidate.rect.h) / cellSize);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) keys.push(`${cx},${cy}`);
      }
      return keys;
    });
    const cellCounts = new Map();
    for (const keys of cellKeysOf) {
      for (const key of keys) cellCounts.set(key, (cellCounts.get(key) || 0) + 1);
    }
    list.forEach((candidate, i) => {
      if (cellKeysOf[i].some((key) => cellCounts.get(key) >= 2)) keep.add(candidate);
    });
  }
  return candidates.filter((candidate) => keep.has(candidate));
}

function horizontalGap(a, b) {
  if (a.x + a.w <= b.x) return b.x - (a.x + a.w);
  if (b.x + b.w <= a.x) return a.x - (b.x + b.w);
  return 0;
}

// Merge consecutive glyph items of one run (same owner, same exact run text,
// same baseline band, non-decreasing x) into a line box. Items of other
// kinds or other owners break the run — paint order is the grouping signal.
function buildLineBoxes(records) {
  const boxes = [];
  let open = null;
  const close = () => { open = null; };
  for (const record of records) {
    const item = record.item;
    if (!record.isText || !record.rect || record.rect.w <= 0 || record.rect.h <= 0) {
      close();
      continue;
    }
    if (record.isGlyph && record.text) {
      const prev = open;
      if (prev
        && prev.owner === record.owner
        && prev.text === record.text
        && record.rect.x >= prev.rect.x - 1e-9
        && horizontalGap(prev.rect, record.rect) <= Math.max(prev.rect.h, record.rect.h)
        && verticallyOverlaps(prev.rect, record.rect)) {
        prev.rect.x = Math.min(prev.rect.x, record.rect.x);
        prev.rect.y = Math.min(prev.rect.y, record.rect.y);
        prev.rect.w = Math.max(prev.rect.x + prev.rect.w, record.rect.x + record.rect.w) - prev.rect.x;
        prev.rect.h = Math.max(prev.rect.y + prev.rect.h, record.rect.y + record.rect.h) - prev.rect.y;
        prev.alpha = Math.max(prev.alpha, record.alpha);
        prev.indices.push(record.index);
        continue;
      }
    }
    const box = {
      rect: { ...record.rect },
      owner: record.owner,
      parent: record.parent,
      text: record.text,
      normalized: normalizeText(record.text),
      alpha: record.alpha,
      indices: [record.index],
    };
    boxes.push(box);
    open = record.isGlyph && record.text ? box : null;
  }
  return boxes;
}

function isAncestorPair(a, b, parentMap) {
  if (a.owner !== undefined && b.owner !== undefined && a.owner === b.owner) return true;
  if (a.parent !== undefined && b.owner !== undefined && a.parent === b.owner) return true;
  if (b.parent !== undefined && a.owner !== undefined && b.parent === a.owner) return true;
  if (parentMap) {
    try {
      if (a.owner !== undefined && b.owner !== undefined) {
        if (parentMap.get(a.owner) === b.owner || parentMap.get(b.owner) === a.owner) return true;
      }
    } catch (_mapError) {
      parentMap = null;
    }
  }
  return false;
}

// Grid-bucketed candidate pair streaming: boxes are hashed into uniform
// cells of `cellSize` (the max box dimension, so any two intersecting boxes
// share a cell) and candidate pairs are yielded lazily as they are found,
// each yielded exactly once. Consumers that stop early (the overlap scan
// reaching its emission cap) never pay to materialize the remaining pairs
// in a pathological mutually-overlapping cell. Dedup uses a Set of yielded
// pair keys; only yielded pairs are recorded, so early exit also bounds
// the Set. Yielded pairs are always [lowerIndex, higherIndex].
function* bucketPairs(boxes, cellSize) {
  const keyOf = (box) => {
    const cx0 = Math.floor(box.rect.x / cellSize);
    const cy0 = Math.floor(box.rect.y / cellSize);
    const cx1 = Math.floor((box.rect.x + box.rect.w) / cellSize);
    const cy1 = Math.floor((box.rect.y + box.rect.h) / cellSize);
    const keys = [];
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) keys.push(`${cx},${cy}`);
    }
    return keys;
  };
  const grid = new Map();
  for (let i = 0; i < boxes.length; i++) {
    for (const key of keyOf(boxes[i])) {
      const cell = grid.get(key);
      if (cell) cell.push(i);
      else grid.set(key, [i]);
    }
  }
  const seen = new Set();
  const n = boxes.length;
  for (const cell of grid.values()) {
    if (cell.length < 2) continue;
    for (let a = 0; a < cell.length; a++) {
      for (let b = a + 1; b < cell.length; b++) {
        const i = cell[a] < cell[b] ? cell[a] : cell[b];
        const j = cell[a] < cell[b] ? cell[b] : cell[a];
        const pairKey = i * n + j;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        yield [i, j];
      }
    }
  }
}

function overlapCellSize(boxes) {
  let max = 0;
  for (const box of boxes) {
    max = Math.max(max, box.rect.w, box.rect.h);
  }
  return max > 0 ? max : 1;
}

function overlapRatio(a, b, options) {
  const area = intersectionArea(a.rect, b.rect);
  if (!(area > 0)) return 0;
  const ratio = area / Math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h);
  return ratio > options.overlapRatioThreshold ? ratio : 0;
}

// Candidate pair stream for the overlap scan. Same-owner pairs can never
// flag (owner guard), so when a cell holds >=2 boxes of one owner and no
// foreign owner, the intra-owner pairs are collapsed to a single
// representative pair per owner per cell: it still flows through
// overlapRatio/emit, but the quadratic remainder is never enumerated.
// Pairs against foreign owners stream normally.
function* overlapCandidatePairs(visible, options) {
  const cellSize = overlapCellSize(visible);
  const grid = new Map();
  for (let idx = 0; idx < visible.length; idx++) {
    const box = visible[idx];
    const cx0 = Math.floor(box.rect.x / cellSize);
    const cy0 = Math.floor(box.rect.y / cellSize);
    const cx1 = Math.floor((box.rect.x + box.rect.w) / cellSize);
    const cy1 = Math.floor((box.rect.y + box.rect.h) / cellSize);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = `${cx},${cy}`;
        const cell = grid.get(key);
        if (cell) cell.push(idx);
        else grid.set(key, [idx]);
      }
    }
  }
  const seen = new Set();
  const n = visible.length;
  const yieldPair = function* (cellA, cellB) {
    const i = cellA < cellB ? cellA : cellB;
    const j = cellA < cellB ? cellB : cellA;
    const key = i * n + j;
    if (seen.has(key)) return;
    seen.add(key);
    yield [i, j];
  };
  for (const cell of grid.values()) {
    if (cell.length < 2) continue;
    const byOwner = new Map();
    for (const idx of cell) {
      const owner = visible[idx].owner;
      const group = byOwner.get(owner);
      if (group) group.push(idx);
      else byOwner.set(owner, [idx]);
    }
    if (byOwner.size === 1) {
      // Single-owner cell: no pair here can flag (the scan skips ancestor
      // pairs, which single-owner pairs always are). Yield one
      // representative pair through the normal path, skip the rest.
      yield* yieldPair(cell[0], cell[1]);
      continue;
    }
    for (const [owner, group] of byOwner) {
      if (group.length < 2 || owner === undefined) continue;
      // One representative intra-owner pair per owner per cell; the scan
      // skips it as an ancestor pair, the remainder are never enumerated.
      yield* yieldPair(group[0], group[1]);
    }
    for (let a = 0; a < cell.length; a++) {
      for (let b = a + 1; b < cell.length; b++) {
        if (visible[cell[a]].owner === visible[cell[b]].owner && visible[cell[a]].owner !== undefined) continue;
        yield* yieldPair(cell[a], cell[b]);
      }
    }
  }
}

function scanTextOverlap(boxes, options, anomalies) {
  const visible = boxes.filter((box) => box.rect.w > 0 && box.rect.h > 0 && box.alpha > options.minAlpha);
  if (visible.length < 2) return;
  let emitted = 0;
  let truncated = false;
  for (const pair of overlapCandidatePairs(visible, options)) {
    const [i, j] = pair;
    const a = visible[i];
    const b = visible[j];
    if (isAncestorPair(a, b, options.parentMap)) continue;
    const ratio = overlapRatio(a, b, options);
    if (!(ratio > 0)) continue;
    if (emitted >= options.maxAnomaliesPerCode) {
      // Reaching the cap alone does not prove more flaggable pairs exist;
      // only this confirming pair justifies the truncated marker.
      truncated = true;
      break;
    }
    anomalies.push({
      code: ANOMALY_CODES.TEXT_OVERLAP,
      detail: `text boxes overlap: ${ratio.toFixed(3)} of the smaller box`
        + ` (threshold ${options.overlapRatioThreshold})`
        + ` owners ${String(a.owner)} / ${String(b.owner)}`
        + ` texts ${JSON.stringify(a.text)} / ${JSON.stringify(b.text)}`,
      indices: [...a.indices, ...b.indices].sort((x, y) => x - y),
    });
    emitted++;
  }
  if (truncated) {
    anomalies.push({
      code: ANOMALY_CODES.TEXT_OVERLAP_TRUNCATED,
      detail: `TEXT_OVERLAP anomalies truncated at ${options.maxAnomaliesPerCode} per code; more overlapping pairs exist`,
      indices: [],
    });
  }
}

// Texts painted >= duplicateMinCount times, grouped by overlapping position:
// two copies group when their rects intersect at all (area > 0). Legit list
// rows stacked at distinct y never intersect, so they never group.
function scanDuplicateText(boxes, textRuns, options, anomalies, itemCount = 0) {
  const candidates = [];
  for (const box of boxes) {
    if (!box.normalized) continue;
    candidates.push({
      normalized: box.normalized,
      text: box.text,
      rect: box.rect,
      indices: [...box.indices],
    });
  }
  // textRuns whose first glyph already contributed a line box are skipped
  // (the `boxes` pass covers them); orphan runs become candidates here.
  // Duplicate textRuns pointing at the same instance keep one candidate.
  // Orphan runs already converted into boxes by the caller are also
  // skipped (matched by rect+text) so they are not counted twice.
  // Count per signature, not a plain set: distinct orphan copies sharing the
  // sentinel index -1 (missing/invalid instanceIndex) produce identical
  // signatures, and each box may satisfy exactly one re-added run.
  const boxRunSignatures = new Map();
  for (const box of boxes) {
    if (Array.isArray(box.indices) && box.indices.length === 1
      && (box.indices[0] === -1 || box.indices[0] >= itemCount)) {
      const r = box.rect;
      const signature = `${box.indices[0]}|${r ? `${r.x},${r.y},${r.w},${r.h}` : ''}|${box.normalized}`;
      boxRunSignatures.set(signature, (boxRunSignatures.get(signature) || 0) + 1);
    }
  }
  for (const run of textRuns) {
    const normalized = normalizeText(readField(run, 'text'));
    if (!normalized) continue;
    const instanceIndex = readField(run, 'instanceIndex');
    if (Number.isInteger(instanceIndex) && instanceIndex >= 0 && instanceIndex < itemCount) continue;
    {
      const r0 = rectOf(run);
      const signature = `${Number.isInteger(instanceIndex) && instanceIndex >= 0 ? instanceIndex : -1}|${r0 ? `${r0.x},${r0.y},${r0.w},${r0.h}` : ''}|${normalized}`;
      const available = boxRunSignatures.get(signature) || 0;
      if (available > 0) {
        boxRunSignatures.set(signature, available - 1);
        continue;
      }
    }
    const rect = rectOf(run);
    if (!rect || rect.w <= 0 || rect.h <= 0) continue;
    candidates.push({
      normalized,
      text: readField(run, 'text'),
      rect,
      indices: [Number.isInteger(instanceIndex) && instanceIndex >= 0 ? instanceIndex : -1],
    });
  }
  const byText = new Map();
  for (const candidate of guardDupTexts(candidates, options)) {
    const list = byText.get(candidate.normalized);
    if (list) list.push(candidate);
    else byText.set(candidate.normalized, [candidate]);
  }
  for (const [normalized, list] of byText) {
    if (list.length < options.duplicateMinCount) continue;
    // Union copies whose rects touch; report each maximal overlapping group
    // that reaches the minimum count. Adjacency comes from the same grid
    // bucketing as the overlap scan, so thousands of same-text rows at
    // distinct y never degenerate into an O(n^2) pairwise walk. Union-find
    // merges touching copies incrementally, so a cell full of mutually
    // overlapping copies stops pairing once everything already shares one
    // component whose size clears the minimum — the pair stream never has
    // to enumerate the cell's quadratic remainder.
    const find = (x) => {
      let root = x;
      while (ufParent[root] !== root) root = ufParent[root];
      while (ufParent[x] !== root) {
        const next = ufParent[x];
        ufParent[x] = root;
        x = next;
      }
      return root;
    };
    const ufParent = list.map((_entry, i) => i);
    const ufSize = new Array(list.length).fill(1);
    let qualifyingPairs = 0;
    for (const [i, j] of bucketPairs(list, overlapCellSize(list))) {
      if (!(intersectionArea(list[i].rect, list[j].rect) > 0)) continue;
      const rootI = find(i);
      const rootJ = find(j);
      if (rootI === rootJ) continue;
      ufParent[rootJ] = rootI;
      ufSize[rootI] += ufSize[rootJ];
      if (ufSize[rootI] >= options.duplicateMinCount) qualifyingPairs++;
      if (qualifyingPairs >= 2) break;
    }
    const adjacency = new Map();
    if (qualifyingPairs < 2) {
      // No component clears the minimum twice over, so the full adjacency
      // walk below (maximal groups) stays cheap to build exhaustively.
      for (let i = 0; i < list.length; i++) adjacency.set(i, []);
      for (const [i, j] of bucketPairs(list, overlapCellSize(list))) {
        if (!(intersectionArea(list[i].rect, list[j].rect) > 0)) continue;
        adjacency.get(i).push(j);
        adjacency.get(j).push(i);
      }
    }
    if (qualifyingPairs >= 2) {
      // Two+ components already clear the minimum after a bounded prefix of
      // the pair stream: emit one consolidated DUPLICATE_TEXT for this text
      // covering every copy the prefix merged, without walking the rest.
      const mergedIndices = [];
      let mergedCount = 0;
      for (let i = 0; i < list.length; i++) {
        if (ufSize[find(i)] < options.duplicateMinCount) continue;
        mergedCount++;
        for (const index of list[i].indices) {
          if (Number.isInteger(index) && index >= 0) mergedIndices.push(index);
        }
      }
      mergedIndices.sort((x, y) => x - y);
      anomalies.push({
        code: ANOMALY_CODES.DUPLICATE_TEXT,
        detail: `text ${JSON.stringify(normalized)} painted ${mergedCount} times in overlapping groups`,
        indices: mergedIndices,
      });
      continue;
    }
    const used = new Array(list.length).fill(false);
    for (let i = 0; i < list.length; i++) {
      if (used[i]) continue;
      const group = [list[i]];
      used[i] = true;
      const queue = [i];
      while (queue.length > 0) {
        const current = queue.shift();
        for (const k of adjacency.get(current) || []) {
          if (used[k]) continue;
          used[k] = true;
          group.push(list[k]);
          queue.push(k);
        }
      }
      if (group.length < options.duplicateMinCount) continue;
      const indices = [];
      for (const entry of group) {
        const entryIndices = Array.isArray(entry.indices) ? entry.indices : [entry.indices];
        for (const index of entryIndices) {
          if (Number.isInteger(index) && index >= 0) indices.push(index);
        }
      }
      indices.sort((x, y) => x - y);
      anomalies.push({
        code: ANOMALY_CODES.DUPLICATE_TEXT,
        detail: `text ${JSON.stringify(normalized)} painted ${group.length} times at overlapping positions`,
        indices,
      });
    }
  }
}

function readItems(plan) {
  try {
    if (plan === null || typeof plan !== 'object') return [];
    const items = readField(plan, 'items');
    if (Array.isArray(items)) return items;
    if (ArrayBuffer.isView(items) || Array.isArray(items)) return Array.from(items);
  } catch (_itemsError) {
    return [];
  }
  return [];
}

function readTextRuns(plan) {
  try {
    const runs = readField(plan, 'textRuns');
    if (Array.isArray(runs)) return runs;
  } catch (_runsError) {
    return [];
  }
  return [];
}

export function scanRenderPlanAnomalies(plan, options = {}) {
  const anomalies = [];
  try {
    const resolved = resolveOptions(options);
    const items = readItems(plan);

    const records = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (item === null || typeof item !== 'object') continue;
      const badGeometry = hasNonFiniteGeometry(item);
      if (badGeometry) {
        anomalies.push({
          code: ANOMALY_CODES.NON_FINITE_GEOMETRY,
          detail: `non-finite geometry at ${badGeometry}`,
          indices: [index],
        });
        continue;
      }
      const rect = rectOf(item);
      const alpha = effectiveAlpha(item);
      records.push({
        index,
        item,
        rect,
        alpha,
        isText: isTextBearing(item),
        isGlyph: isGlyphKind(readField(item, 'kind')),
        text: textOfItem(item),
        owner: ownerOf(item),
        parent: parentOfItem(item),
      });
      if (rect && (rect.w === 0 || rect.h === 0) && hasVisiblePaint(item, alpha)) {
        anomalies.push({
          code: ANOMALY_CODES.ZERO_SIZE_PAINT,
          detail: `visible paint item with zero-size rect [${rect.x}, ${rect.y}, ${rect.w}, ${rect.h}]`,
          indices: [index],
        });
      }
    }

    const boxes = buildLineBoxes(records);
    const textRuns = readTextRuns(plan);
    for (const run of textRuns) {
      const instanceIndex = readField(run, 'instanceIndex');
      if (Number.isInteger(instanceIndex) && instanceIndex >= 0 && instanceIndex < items.length) continue;
      const rect = rectOf(run);
      if (!rect || rect.w <= 0 || rect.h <= 0) continue;
      const text = textOfItem(run);
      boxes.push({
        rect,
        owner: ownerOf(run),
        parent: parentOfItem(run),
        text,
        normalized: normalizeText(text),
        alpha: effectiveAlpha(run),
        indices: [Number.isInteger(instanceIndex) && instanceIndex >= 0 ? instanceIndex : -1],
      });
    }
    scanTextOverlap(boxes, resolved, anomalies);
    scanDuplicateText(boxes, textRuns, resolved, anomalies, items.length);
  } catch (_scanError) {
    // Defensive contract: never throw. Anomalies gathered before an
    // unexpected failure are still returned.
  }
  return { ok: anomalies.length === 0, anomalies };
}
