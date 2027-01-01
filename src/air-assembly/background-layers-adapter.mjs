/**
 * Background layer paint adapter (M709, hardened M724).
 *
 * `StyleResolver#getBackgroundLayers` exposes parsed `background-image` layer
 * metadata, including conic gradients (`gradient.type === 'conic'`, see M604).
 * The frozen gradient record and shader only encode linear and radial kinds:
 * the render plan normalizes any non-radial gradient to a linear gradient.
 * Passing a conic layer straight through the paint provider therefore paints
 * it as a wrong linear gradient instead of keeping it metadata-only.
 *
 * This adapter rewrites conic gradient entries to an explicitly unsupported
 * paint marker (`type: 'conic-gradient'`, original gradient metadata kept)
 * that the render plan records as `paint: 'metadata-only'` with
 * `reason: 'unsupported-layer'`. Entry indexes are preserved so mixed
 * conic + linear/radial/url lists keep CSS layer order and layer counts.
 * Lists without conic gradients are returned by reference unchanged.
 *
 * M724 hardening (paint-boundary fail-safety, mirroring the hostile-input
 * discipline of the side-record validators):
 * - A layer is conic-risk when ANY of its gradient kind carriers (`type`,
 *   `kind`, `gradientType`) reads as `'conic'` (case/whitespace-insensitive).
 *   The render plan resolves `kind` before `type`, so a shadowed
 *   `{ type: 'linear', kind: 'conic' }` layer would otherwise still paint
 *   (as linear) even though an earlier carrier declares conic.
 * - Property reads never throw: a layer whose `type`/`gradient` cannot be
 *   inspected (throwing getter, revoked proxy, ...) is rewritten to the
 *   unsupported marker with `gradient: null` instead of propagating the
 *   throw into the frame path or passing the unreadable layer through.
 *   The same discipline covers the entry points themselves: revoked-proxy
 *   inputs are returned unchanged (`adaptBackgroundLayersForPaint`) or as
 *   null extras, index reads that throw before the first rewrite still
 *   preserve entry indexes, and a list whose `length` cannot be read
 *   collapses to a single marker entry instead of passing its layers
 *   through unadapted. The M899 conic-stamp path (`attachConicParamsToLayers`)
 *   honors the same contract (P2-1): prior hostile slots fill with the safe
 *   marker instead of being re-read, stops/colors are read per element via
 *   safeGet (a throwing element/channel degrades that stop only), the layer
 *   spread is guarded, and the entry point itself is wrapped so nothing
 *   propagates into the frame path.
 * - `adaptBoxExtrasForPaint` applies the same guard to a BoxExtras record's
 *   `backgroundLayers` (and its `background_layers` alias, including when
 *   the primary field is present but null): the render plan
 *   also consumes layer lists carried on normalized styles fed from box
 *   extras, so guarding only the `getBackgroundLayers` provider left that
 *   path able to paint conic as linear. Records without conic/hostile
 *   layers are returned by reference unchanged.
 *
 * M974: air-render M900 shipped the conic paint primitive (kind
 * `CONIC_GRAD` = 10, `createInstanceFields`/`conicGradientGeometry`), so the
 * adapter no longer rewrites readable conic layers to the unsupported
 * marker. A conic layer whose stops resolve (concrete offsets via the M899
 * folding above, falling back to the CSS fixup downstream) passes through
 * as a structured paintable gradient layer
 * (`{ type: 'gradient', gradient: { kind: 'conic', type: 'conic', angle,
 * fromAngleDeg, angleDeg, descriptor, stops: [{offset, color}], repeating:
 * false }, conicStops, conicResolved? }`): the `repeating` flag is cleared
 * on the runtime-facing copy only (the M900 shader wraps the angular
 * parameter itself, and the full procedural params keep the authored flag),
 * so the runtime emits exactly one paint item per conic layer and the
 * assembly draw boundary converts that item to the exact M900 conic item
 * shape (`background-geometry.applyBackgroundGeometryToPlan`). The
 * unsupported marker is now fail-closed only: hostile/unreadable layers and
 * malformed conic layers (no readable stops at all) still become
 * `{ type: 'conic-gradient', gradient: null | original }` markers and
 * never paint as linear. `attachConicParamsToLayers` keeps its M899
 * marker-stamping contract for direct callers, and hostile non-conic
 * behavior is unchanged.
 *
 * M935: every layer emitted through this adapter carries its
 * `background-repeat` flags as a normalized `backgroundRepeat: {x, y}`
 * record (see `normalizeBackgroundRepeatEntry`), on pass-through layers
 * and on the conic rewrite path alike. Lists whose layers carry no
 * repeat carrier at all keep the M709 by-reference fast path untouched.
 *
 * M1039 (paint order + list cycling audit): the layer list this adapter
 * returns is in CSS-declared order — index 0 is the FIRST/topmost layer
 * (`background-image: linear-gradient(...), url(card.png)` means the
 * gradient paints OVER the url). This adapter therefore never reorders,
 * reverses, sorts, or drops entries: rewrites keep the entry index, and
 * the render plan (`buildRenderPlan`) is the sole reversal point, painting
 * the last CSS layer first (bottom) and the topmost layer last. Do not
 * "fix" the apparent reverse paint order here.
 *
 * Comma splitting and per-layer list cycling live upstream/downstream of
 * this adapter, not in it (this module consumes already-parsed layer
 * records and joins no CSS text): `air-style/value-tokenize.mjs`
 * `splitTopLevel` (mirrored by the Rust value kernel behind
 * `air-style/value-core-adapter.mjs`) splits
 * `background`/`background-image` values only at top-level commas
 * (parenthesis depth and quotes tracked, so commas inside
 * `linear-gradient(90deg, red, blue)`, `rgba(...)`, and quoted `url(...)`
 * texts never split layers), and `background-geometry.resolveBackgroundGeometry`
 * cycles shorter size/position/repeat lists modulo their length over the
 * layer count (CSS Backgrounds 3 §3.4). `background-color` is a single
 * value painted under every image layer by the render plan; it is never
 * a per-layer entry here. The helpers exported below make that contract
 * explicit and testable at this boundary without duplicating the parsers:
 * `splitBackgroundLayerList` (top-level comma split, same algorithm),
 * `cycleBackgroundLayerList` (modulo cycling), and
 * `backgroundLayerPaintOrder` (CSS indices in bottom-first paint order).
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

export const CONIC_PAINT_UNSUPPORTED_TYPE = 'conic-gradient';

// ---------------------------------------------------------------------------
// M1039: multi-layer order / top-level splitting / list cycling contract
// ---------------------------------------------------------------------------
//
// CSS Backgrounds 3 paints the FIRST listed background layer topmost. The
// upstream parser (`air-style/value-core-adapter.mjs`
// `parseBackgroundImageLayers`, backed by Rust
// `air_style_value_parse_background_image_layers`) already returns layers in
// that CSS-declared order, and
// this adapter preserves it entry-for-entry. The render plan reverses at
// paint time (last CSS layer first). The helpers below pin the same
// contract at this boundary so layer-text splitting and per-layer list
// cycling can be tested against the adapter consumers without re-parsing
// CSS in the frame path. None of them throws on hostile input.

/**
 * Split a CSS background layer list on top-level commas only: commas
 * nested inside parentheses (gradients, `rgba()`, `url(...)`, `calc()`, …)
 * or inside single/double quotes never split, and a backslash escape
 * inside quotes protects the following character. Mirrors
 * `air-style/value-tokenize.mjs` `splitTopLevel(text, ',')` (kept local so this adapter
 * stays dependency-free for its hostile-input boundary tests). Returns
 * `[]` for non-string input; an empty string yields `['']` like the
 * upstream splitter, so callers can distinguish "no layers" from
 * "one empty layer" the same way `parseBackgroundImageLayers` does.
 *
 * @param {*} text
 * @returns {string[]}
 */
export function splitBackgroundLayerList(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Cycle a per-layer CSS list (repeat/size/position/…) to `layerCount`
 * entries per CSS Backgrounds 3 §3.4: entry `i` is
 * `list[i % list.length]`, so a one-entry list (e.g.
 * `background-repeat: no-repeat`) repeats for every layer instead of
 * leaving trailing layers undefined. An empty/absent list falls back to
 * `fallback` (called with the index) for every layer; a non-positive or
 * non-integer `layerCount` yields `[]`. Never returns a shorter array
 * than `layerCount` when `layerCount > 0` — the exact failure mode of
 * indexing a short list directly (`list[i]` → `undefined`).
 *
 * @param {Array<*>|*} list
 * @param {*} layerCount
 * @param {function(number): *} [fallback]
 * @returns {Array<*>}
 */
export function cycleBackgroundLayerList(list, layerCount, fallback) {
  let count = 0;
  try {
    count = typeof layerCount === 'number' && Number.isFinite(layerCount)
      && layerCount > 0 ? Math.floor(layerCount) : 0;
  } catch {
    count = 0;
  }
  if (count === 0) return [];
  let length = 0;
  try {
    length = Array.isArray(list) ? list.length : 0;
  } catch {
    length = 0;
  }
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    if (length > 0) {
      const read = safeGet(list, i % length);
      out[i] = read.ok ? read.value : (typeof fallback === 'function' ? fallback(i) : undefined);
    } else {
      out[i] = typeof fallback === 'function' ? fallback(i) : undefined;
    }
  }
  return out;
}

/**
 * CSS paint order for a layer list in CSS-declared order (index 0 =
 * topmost): the bottom-most (last) layer paints first, so the result is
 * `[layerCount - 1, ..., 1, 0]`. This is the order the render plan emits
 * items in; the adapter itself keeps CSS order and never applies this
 * reversal. Non-positive counts yield `[]`.
 *
 * @param {*} layerCount
 * @returns {number[]}
 */
// HOT20: memoized reverse paint-order tables for the common small layer counts
// (CSS backgrounds rarely exceed a handful of layers). Each call returns a
// fresh copy so caller mutation can never poison the cached table.
const BG_PAINT_ORDER_CACHE_LIMIT = 16;
const BG_PAINT_ORDER_CACHE = new Array(BG_PAINT_ORDER_CACHE_LIMIT + 1);

export function backgroundLayerPaintOrder(layerCount) {
  let count = 0;
  try {
    count = typeof layerCount === 'number' && Number.isFinite(layerCount)
      && layerCount > 0 ? Math.floor(layerCount) : 0;
  } catch {
    count = 0;
  }
  if (count <= BG_PAINT_ORDER_CACHE_LIMIT) {
    let cached = BG_PAINT_ORDER_CACHE[count];
    if (cached === undefined) {
      cached = [];
      for (let i = count - 1; i >= 0; i -= 1) cached.push(i);
      BG_PAINT_ORDER_CACHE[count] = cached;
    }
    return cached.slice();
  }
  const order = [];
  for (let i = count - 1; i >= 0; i -= 1) order.push(i);
  return order;
}

const GRADIENT_KIND_FIELDS = Object.freeze(['type', 'kind', 'gradientType']);

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

// `Array.isArray` itself throws on revoked proxies; treat those as non-arrays
// so the never-throws contract holds at the entry points too.
function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isConicKindValue(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'conic';
}

// Classify one layer without ever throwing:
//   'conic'   - a gradient layer declaring conic on any kind carrier
//   'hostile' - the layer cannot be inspected (a read threw); paint-unsafe
//   'other'   - anything else (linear/radial/url/invalid shapes pass through;
//               the render plan already marks non-gradient/non-url entries
//               metadata-only, so only conic coercion needs this guard)
function classifyBackgroundLayer(layer) {
  if (!layer || typeof layer !== 'object') return 'other';
  const type = safeGet(layer, 'type');
  if (!type.ok) return 'hostile';
  if (type.value !== 'gradient') return 'other';
  const gradient = safeGet(layer, 'gradient');
  if (!gradient.ok) return 'hostile';
  if (!gradient.value || typeof gradient.value !== 'object') return 'other';
  for (const field of GRADIENT_KIND_FIELDS) {
    const kind = safeGet(gradient.value, field);
    if (!kind.ok) return 'hostile';
    if (isConicKindValue(kind.value)) return 'conic';
  }
  return 'other';
}

/**
 * True for a resolver background layer carrying a conic gradient
 * (`{ type: 'gradient', gradient: { type|kind: 'conic', ... } }`). Any kind
 * carrier declaring `'conic'` counts (see module header), and unreadable
 * (hostile) layers report false here while `adaptBackgroundLayersForPaint`
 * still rewrites them to the unsupported marker. Never throws.
 *
 * @param {*} layer
 * @returns {boolean}
 */
export function isConicGradientLayer(layer) {
  return classifyBackgroundLayer(layer) === 'conic';
}

const CONIC_ANGLE_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i;
const CONIC_ANGLE_LOWER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/;
const VAR_CALL_TOKEN_RE = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([\s\S]*?))?\s*\)$/i;
const BG_REPEAT_SPLIT_RE = /\s+/;

const BG_REPEAT_STYLES = new Set(['repeat', 'no-repeat', 'repeat-x', 'repeat-y', 'round', 'space']);
const BG_REPEAT_AXIS_KEYWORDS = new Set(['repeat', 'no-repeat', 'round', 'space']);
const BG_REPEAT_AXIS_CANONICAL = new Map([
  ['repeat', 'repeat'],
  ['no-repeat', 'no-repeat'],
  ['round', 'round'],
  ['space', 'space'],
  ['repeat-x', 'repeat'],
  ['repeat-y', 'no-repeat'],
]);

// M935: normalize any repeat carrier into the `{ x, y }` axis record that
// `background-geometry` emits (CSS Backgrounds 3 computed form: one pair
// of keywords per layer). Accepts the computed `backgroundRepeat`
// `{x, y}` record, a resolver layer's raw `repeat` string (`'repeat-x'`,
// `'space no-repeat'`, …), a `repeat` boolean (render-plan mirror form:
// gradient-repeating → repeat/repeat, otherwise no-repeat), and
// `backgroundGeometry.repeat`. Returns null when no usable carrier is
// present. Never throws (throwing getters degrade to null).
export function normalizeBackgroundRepeatEntry(layer) {
  try {
    if (!layer || typeof layer !== 'object') return null;
    const fromString = (raw) => {
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim().toLowerCase();
      if (!trimmed) return null;
      const tokens = trimmed.split(BG_REPEAT_SPLIT_RE);
      if (tokens.length === 1) {
        if (tokens[0] === 'repeat-x') return { x: 'repeat', y: 'no-repeat' };
        if (tokens[0] === 'repeat-y') return { x: 'no-repeat', y: 'repeat' };
        return BG_REPEAT_AXIS_KEYWORDS.has(tokens[0]) ? { x: tokens[0], y: tokens[0] } : null;
      }
      if (tokens.length === 2 && BG_REPEAT_AXIS_KEYWORDS.has(tokens[0]) && BG_REPEAT_AXIS_KEYWORDS.has(tokens[1])) {
        return { x: tokens[0], y: tokens[1] };
      }
      return null;
    };
    const axisRecord = (raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const xRead = safeGet(raw, 'x');
      const yRead = safeGet(raw, 'y');
      if (!xRead.ok && !yRead.ok) return null;
      // HOT20: single-axis keyword map replaces trim/lowercase/has chain per axis.
      const axis = (value) => {
        if (typeof value !== 'string') return null;
        return BG_REPEAT_AXIS_CANONICAL.get(value.trim().toLowerCase()) ?? null;
      };
      const x = axis(xRead.value);
      const y = axis(yRead.value);
      if (x === null && y === null) return null;
      // M1039: a bogus/absent axis degrades to the CSS initial (`repeat`,
      // per `background-geometry.parseBackgroundRepeatEntry`/`coerceRepeatEntry`),
      // never by copying the sibling axis — `{x:'bogus', y:'space'}` must not
      // silently become `{x:'space', y:'space'}`. The `|| sibling` fill below
      // remains only for the genuinely-absent-axis computed form, where the
      // present axis already holds a valid keyword.
      if (xRead.ok && xRead.value !== undefined && xRead.value !== null && x === null) {
        return { x: 'repeat', y: y || 'repeat' };
      }
      if (yRead.ok && yRead.value !== undefined && yRead.value !== null && y === null) {
        return { x: x || 'repeat', y: 'repeat' };
      }
      return { x: x || y, y: y || x };
    };
    for (const field of ['backgroundRepeat', 'repeatX', 'repeatString']) {
      const read = safeGet(layer, field);
      if (!read.ok) continue;
      const normalized = axisRecord(read.value) || fromString(read.value);
      if (normalized) return normalized;
    }
    const repeatRead = safeGet(layer, 'repeat');
    if (repeatRead.ok) {
      if (typeof repeatRead.value === 'boolean') {
        return repeatRead.value ? { x: 'repeat', y: 'repeat' } : { x: 'no-repeat', y: 'no-repeat' };
      }
      const normalized = fromString(repeatRead.value) || axisRecord(repeatRead.value);
      if (normalized) return normalized;
    }
    const geometryRead = safeGet(layer, 'backgroundGeometry');
    if (geometryRead.ok && geometryRead.value && typeof geometryRead.value === 'object') {
      const geomRepeat = safeGet(geometryRead.value, 'repeat');
      if (geomRepeat.ok) {
        const normalized = axisRecord(geomRepeat.value) || fromString(geomRepeat.value);
        if (normalized) return normalized;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// M1361: per-layer geometry carriers that ride a rewrite. A rewritten
// layer keeps its OWN size/position/repeat/origin/clip (never a sibling's),
// so the downstream geometry/tile pass pairs metadata with the right
// gradient/image handle. `backgroundRepeat` is owned by the adapter's
// normalization and stamped separately by callers.
const LAYER_GEOMETRY_FIELDS = Object.freeze([
  'size', 'position', 'origin', 'clip',
  'backgroundSize', 'backgroundPosition', 'backgroundOrigin', 'backgroundClip',
  'backgroundGeometry',
]);

function layerGeometryCarriers(layer) {
  const carriers = {};
  for (const field of LAYER_GEOMETRY_FIELDS) {
    const read = safeGet(layer, field);
    if (read.ok && read.value !== undefined) carriers[field] = read.value;
  }
  return carriers;
}

// Shallow-spread `layer` copying every safely readable own enumerable
// carrier; returns null when the spread itself throws (hostile Proxy).
function spreadLayerSafely(layer) {
  try {
    return { ...layer };
  } catch {
    return null;
  }
}

function unsupportedMarker(layer) {
  const gradient = safeGet(layer, 'gradient');
  const repeat = normalizeBackgroundRepeatEntry(layer);
  return {
    ...layerGeometryCarriers(layer),
    type: CONIC_PAINT_UNSUPPORTED_TYPE,
    gradient: gradient.ok && gradient.value && typeof gradient.value === 'object' ? gradient.value : null,
    ...(repeat ? { backgroundRepeat: repeat } : {}),
  };
}

// M974: structured paintable copy of a readable conic layer (see header).
// `conicStops` comes from the M899 folding above (`{ offset, color }` with
// numeric/concrete offsets or null); the runtime gradient reaches its CSS
// fixup with those same concrete offsets, so the only stops kept here are
// the ones the fold could read. The authored `repeating` flag is cleared
// on this copy (M900 conic wraps angularly regardless); the full procedural
// params stamped downstream keep the authored flag. `descriptor` (the raw
// `at ...` text) rides along so `conicProceduralParams` downstream keeps
// honoring `at x y`. Angle carriers mirror background-geometry: a numeric
// `angle`/`fromAngleDeg` wins, then a string `from`. Returns null when the
// gradient has no readable stops at all (malformed conic -> fail-closed
// marker). Never throws.
function paintableConicLayer(layer, vars) {
  if (!layer || typeof layer !== 'object') return null;
  const gradientRead = safeGet(layer, 'gradient');
  if (!gradientRead.ok || !gradientRead.value || typeof gradientRead.value !== 'object') return null;
  const gradient = gradientRead.value;
  const offsets = conicStopOffsets(gradient, vars);
  if (offsets.length === 0) return null;
  const stopsRead = safeGet(gradient, 'stops');
  const rawStops = stopsRead.ok && safeIsArray(stopsRead.value) ? stopsRead.value : [];
  const stops = offsets.map((offset, index) => {
    const stopRead = safeGet(rawStops, index);
    const stop = stopRead.ok ? stopRead.value : null;
    return { offset, color: conicStopColor(stop) };
  });
  let angle = null;
  const numericCarrier = (field) => {
    const read = safeGet(gradient, field);
    if (read.ok && typeof read.value === 'number' && Number.isFinite(read.value)) return read.value;
    return null;
  };
  angle = numericCarrier('angle');
  if (angle === null) angle = numericCarrier('fromAngleDeg');
  if (angle === null) angle = numericCarrier('angleDeg');
  if (angle === null) {
    const fromRead = safeGet(gradient, 'from');
    const raw = fromRead.ok ? fromRead.value : null;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      angle = raw;
    } else if (typeof raw === 'string') {
      const match = CONIC_ANGLE_TOKEN_RE.exec(raw.trim());
      if (match) {
        const value = Number(match[1]);
        const unit = match[2].toLowerCase();
        angle = unit === 'deg' ? value
          : unit === 'rad' ? (value * 180) / Math.PI
            : unit === 'grad' ? value * 0.9
              : value * 360;
      }
    }
  }
  const descriptor = (() => {
    const read = safeGet(gradient, 'descriptor');
    return read.ok && typeof read.value === 'string' ? read.value : null;
  })();
  const repeat = normalizeBackgroundRepeatEntry(layer);
  const conicStops = stops.map((stop) => ({ offset: stop.offset, color: stop.color.slice() }));
  // M1361: spread the authored layer first so its own geometry carriers
  // (size/position/origin/clip/backgroundGeometry/…) survive the conic
  // rewrite; the structured conic fields below win on their own keys.
  const authored = spreadLayerSafely(layer) || {};
  return {
    ...authored,
    ...layerGeometryCarriers(layer),
    type: 'gradient',
    gradient: {
      type: 'conic',
      kind: 'conic',
      fromAngleDeg: angle,
      angle:
        angle === null ? 0 : ((angle % 360) + 360) % 360,
      descriptor,
      repeating: false,
      stops,
    },
    conicStops,
    ...(offsets.some((offset) => offset !== null) ? { conicResolved: true } : {}),
    ...(repeat ? { backgroundRepeat: repeat } : {}),
  };
}

// M899: concrete conic stop offsets for one gradient record, computed
// WITHOUT importing background-geometry (keeps this adapter dependency-free
// for its hostile-input boundary tests). Mirrors conicStopOffset there:
// numeric position/offset, '%'/'deg'/'turn' string tokens (incl. a bare
// var(--name[, fallback]) resolved through `vars`), and {value, unit}
// percent/angle lengths fold to fractions; px/em length stops stay null.
function concreteConicStopOffset(stop, vars) {
  const lookup = (name) => {
    try {
      if (vars instanceof Map) return vars.has(name) ? vars.get(name) : undefined;
      if (typeof vars === 'function') return vars(name);
      if (vars && typeof vars === 'object') return vars[name];
    } catch {
      return undefined;
    }
    return undefined;
  };
  const substitute = (token) => {
    if (typeof token !== 'string') return null;
    let text = token.trim();
    for (let depth = 0; depth < 8; depth += 1) {
      const match = VAR_CALL_TOKEN_RE.exec(text);
      if (!match) return text;
      const raw = lookup(match[1]);
      if (raw === undefined || raw === null) {
        if (match[2] === undefined) return null;
        text = match[2].trim();
      } else {
        text = String(raw).trim();
      }
    }
    return null;
  };
  const fromToken = (token) => {
    const substituted = substitute(token);
    if (substituted === null || substituted === '') return null;
    const text = substituted.trim().toLowerCase();
    if (text.endsWith('%')) {
      const n = Number(text.slice(0, -1));
      return Number.isFinite(n) ? n / 100 : null;
    }
    const angle = CONIC_ANGLE_LOWER_RE.exec(text);
    if (angle) {
      const value = Number(angle[1]);
      if (!Number.isFinite(value)) return null;
      if (angle[2] === 'deg') return value / 360;
      if (angle[2] === 'rad') return (value * 180) / Math.PI / 360;
      if (angle[2] === 'grad') return value * 0.9 / 360;
      return value;
    }
    const bare = Number(text);
    return text !== '' && Number.isFinite(bare) ? bare : null;
  };
  const fromCandidate = (candidate) => {
    if (typeof candidate === 'number') return Number.isFinite(candidate) ? candidate : null;
    if (typeof candidate === 'string') return fromToken(candidate);
    if (candidate && typeof candidate === 'object') {
      const valueRead = safeGet(candidate, 'value');
      const unitRead = safeGet(candidate, 'unit');
      const value = valueRead.ok ? valueRead.value : undefined;
      const unit = unitRead.ok && typeof unitRead.value === 'string' ? unitRead.value.toLowerCase() : null;
      if (typeof value !== 'number' || !Number.isFinite(value) || unit === null) return null;
      if (unit === '%') return value / 100;
      if (unit === 'deg') return value / 360;
      if (unit === 'rad') return (value * 180) / Math.PI / 360;
      if (unit === 'grad') return value * 0.9 / 360;
      if (unit === 'turn') return value;
      return null;
    }
    return null;
  };
  for (const field of ['position', 'offset', 'length', 'rawPosition', 'raw']) {
    const read = safeGet(stop, field);
    if (!read.ok) continue;
    const offset = fromCandidate(read.value);
    if (offset !== null) return offset;
  }
  return null;
}

function safeStopsLength(stops) {
  try {
    const len = stops.length;
    return typeof len === 'number' && Number.isFinite(len) && len > 0 ? len : 0;
  } catch {
    return 0;
  }
}

function conicStopOffsets(gradient, vars) {
  const stops = safeGet(gradient, 'stops');
  if (!stops.ok || !safeIsArray(stops.value)) return [];
  const list = stops.value;
  const offsets = [];
  for (let index = 0; index < safeStopsLength(list); index += 1) {
    const read = safeGet(list, index);
    if (!read.ok || !read.value || typeof read.value !== 'object') {
      offsets.push(null);
      continue;
    }
    offsets.push(concreteConicStopOffset(read.value, vars));
  }
  return offsets;
}

function conicStopColor(stop) {
  let color = [0, 0, 0, 1];
  if (!stop || typeof stop !== 'object') return color;
  const colorRead = safeGet(stop, 'color');
  const raw = colorRead.ok ? colorRead.value : null;
  if (Array.isArray(raw)) {
    // M974: the paintable conic copy carries `[r,g,b,a]` array colors;
    // re-stamping it must keep them instead of degrading to opaque black.
    const channel = (value, fallback) => {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(1, Math.max(0, n));
    };
    return [
      channel(raw[0], 0),
      channel(raw[1], 0),
      channel(raw[2], 0),
      channel(raw[3], 1),
    ];
  }
  if (raw && typeof raw === 'object') {
    const channel = (value, fallback) => {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(1, Math.max(0, n));
    };
    const r = safeGet(raw, 'r');
    const g = safeGet(raw, 'g');
    const b = safeGet(raw, 'b');
    const a = safeGet(raw, 'a');
    color = [
      r.ok ? channel(r.value, 0) : 0,
      g.ok ? channel(g.value, 0) : 0,
      b.ok ? channel(b.value, 0) : 0,
      a.ok ? channel(a.value, 1) : 1,
    ];
  }
  return color;
}

/**
 * M899: attach concrete conic stop offsets to unsupported conic markers.
 * Each marker gains `conicStops: [{offset, color}]` (offset = concrete
 * fraction or null, color = the stop's resolved `[r,g,b,a]` when present)
 * plus, when at least one stop resolved, `conicResolved: true`. Stop
 * positions given as raw `'40%'` / `'144deg'` strings, `{value, unit}`
 * percent/angle lengths, or a bare `var(--name[, fallback])` token fold to
 * fractions (`vars` = Map/plain object/lookup, e.g. `--charge`); unresolved
 * stops keep `offset: null` (the CSS fixup in background-geometry fills
 * them). Colors normalize like conicProceduralParams (channels clamped to
 * [0,1], missing alpha = 1, missing color = opaque black). Lists without
 * conic layers are returned by reference unchanged; input is never mutated.
 * Never throws.
 *
 * @param {Array<object>|*} layers
 * @param {*} [vars]
 * @returns {Array<object>|*}
 */
export function attachConicParamsToLayers(layers, vars) {
  return attachConicParamsToLayersSkipping(layers, vars, null);
}

function attachConicParamsToLayersSkipping(layers, vars, skipIndices) {
  try {
    return attachConicParamsToLayersInner(layers, vars, skipIndices);
  } catch {
    return layers;
  }
}

function attachConicParamsToLayersInner(layers, vars, skipIndices) {
  if (!safeIsArray(layers)) return layers;
  let length;
  try {
    length = layers.length;
  } catch {
    return layers;
  }
  if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) return layers;
  const skipCount = skipIndices === null ? 0 : skipIndices.length;
  let skipCursor = 0;
  let out = null;
  const ensureOut = (upto) => {
    if (out !== null) return;
    out = [];
    let priorSkip = 0;
    for (let j = 0; j < upto; j += 1) {
      if (priorSkip < skipCount && skipIndices[priorSkip] === j) {
        priorSkip += 1;
        out.push(layers[j]);
        continue;
      }
      const prior = safeGet(layers, j);
      out.push(prior.ok ? prior.value : { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
    }
  };
  for (let i = 0; i < length; i += 1) {
    if (skipCursor < skipCount && skipIndices[skipCursor] === i) {
      skipCursor += 1;
      if (out !== null) out.push(layers[i]);
      continue;
    }
    const read = safeGet(layers, i);
    if (!read.ok) {
      ensureOut(i);
      out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
      continue;
    }
    const layer = read.value;
    if (!layer || typeof layer !== 'object') {
      if (out !== null) out.push(layer);
      continue;
    }
    // One hostile layer must not abort the stamp for its siblings: degrade
    // that entry to the unsupported marker and keep scanning (index kept).
    try {
      const typeRead = safeGet(layer, 'type');
      const gradientRead = safeGet(layer, 'gradient');
      const type = typeRead.ok ? typeRead.value : undefined;
      const gradient = gradientRead.ok ? gradientRead.value : null;
      const isMarker = type === CONIC_PAINT_UNSUPPORTED_TYPE;
      const isConicGradient = type === 'gradient' && gradient && typeof gradient === 'object'
        && GRADIENT_KIND_FIELDS.some((field) => {
          const valueRead = safeGet(gradient, field);
          const value = valueRead.ok ? valueRead.value : undefined;
          return isConicKindValue(value);
        });
      if (!isMarker && !isConicGradient) {
        if (out !== null) out.push(layer);
        continue;
      }
      if (!gradient || typeof gradient !== 'object') {
        if (out !== null) out.push(layer);
        continue;
      }
      const offsets = conicStopOffsets(gradient, vars);
      const stopsRead = safeGet(gradient, 'stops');
      const rawStops = stopsRead.ok && safeIsArray(stopsRead.value) ? stopsRead.value : [];
      const conicStops = offsets.map((offset, index) => {
        const stopRead = safeGet(rawStops, index);
        const stop = stopRead.ok ? stopRead.value : null;
        return { offset, color: conicStopColor(stop) };
      });
      if (conicStops.length === 0) {
        const repeatOnly = normalizeBackgroundRepeatEntry(layer);
        if (repeatOnly !== null) {
          ensureOut(i);
          try {
            out.push({ ...layer, backgroundRepeat: repeatOnly });
          } catch {
            out.push(layer);
          }
        } else if (out !== null) {
          out.push(layer);
        }
        continue;
      }
      const repeat = normalizeBackgroundRepeatEntry(layer);
      ensureOut(i);
      let stamped;
      try {
        stamped = {
          ...layer,
          conicStops,
          ...(repeat ? { backgroundRepeat: repeat } : {}),
          ...(offsets.some((offset) => offset !== null) ? { conicResolved: true } : {}),
        };
      } catch {
        stamped = {
          type: CONIC_PAINT_UNSUPPORTED_TYPE,
          gradient,
          conicStops,
          ...(repeat ? { backgroundRepeat: repeat } : {}),
          ...(offsets.some((offset) => offset !== null) ? { conicResolved: true } : {}),
        };
      }
      out.push(stamped);
    } catch {
      ensureOut(i);
      out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
    }
  }
  return out === null ? layers : out;
}

/**
 * Convert a resolver background layer list into a paint-safe list for the
 * runtime render plan. Readable conic gradient layers pass through as
 * structured paintable conic layers carrying concrete `conicStops`
 * (M974; the runtime linear emission is converted to the M900 conic paint
 * item at the assembly draw boundary); layers that cannot be inspected
 * and malformed conic layers become unsupported metadata-only markers; all
 * other layers are passed through untouched. Never throws and never
 * mutates the input list.
 *
 * @param {Array<object>|null|undefined} layers
 * @returns {Array<object>|null|undefined} new list when a layer was rewritten, otherwise the input
 */
const ADAPT_LAYERS_CACHE_LIMIT = 256;
const ADAPT_LAYERS_MAX_ITEMS = 64;
const adaptLayersCache = new Map();

function readAdaptLayerSignature(item) {
  const sig = [item];
  if (!item || typeof item !== 'object') return sig;
  const typeRead = safeGet(item, 'type');
  if (!typeRead.ok) return null;
  sig.push(typeRead.value);
  for (const field of [
    'backgroundRepeat', 'repeat', 'repeatX', 'repeatString', 'backgroundGeometry',
    'size', 'position', 'origin', 'clip', 'backgroundSize', 'backgroundPosition',
    'backgroundOrigin', 'backgroundClip', 'conicStops', 'conicResolved',
  ]) {
    const read = safeGet(item, field);
    if (!read.ok) return null;
    const value = read.value;
    sig.push(value);
    if (value && typeof value === 'object') {
      sig.push(value.x, value.y, value.repeat, JSON.stringify(value));
    } else {
      sig.push(undefined, undefined, undefined, undefined);
    }
  }
  if (typeRead.value !== 'gradient') return sig;
  const gradientRead = safeGet(item, 'gradient');
  if (!gradientRead.ok) return null;
  const gradient = gradientRead.value;
  sig.push(gradient);
  if (!gradient || typeof gradient !== 'object') return sig;
  for (const field of ['type', 'kind', 'gradientType', 'angle', 'angleDeg', 'fromAngleDeg', 'from', 'descriptor', 'repeating']) {
    const read = safeGet(gradient, field);
    if (!read.ok) return null;
    sig.push(read.value);
  }
  const stopsRead = safeGet(gradient, 'stops');
  if (!stopsRead.ok) return null;
  const stops = stopsRead.value;
  sig.push(stops);
  if (!safeIsArray(stops)) return sig;
  if (stops.length > 64) return null;
  sig.push(stops.length);
  for (let i = 0; i < stops.length; i += 1) {
    const stopRead = safeGet(stops, i);
    if (!stopRead.ok) return null;
    const stop = stopRead.value;
    sig.push(stop);
    if (!stop || typeof stop !== 'object') {
      for (let k = 0; k < 21; k += 1) sig.push(undefined);
      continue;
    }
    for (const field of ['position', 'offset', 'length', 'rawPosition', 'raw']) {
      const read = safeGet(stop, field);
      if (!read.ok) return null;
      const value = read.value;
      sig.push(value);
      if (value && typeof value === 'object' && !safeIsArray(value)) {
        sig.push(value.value, value.unit);
      } else {
        sig.push(undefined, undefined);
      }
    }
    const colorRead = safeGet(stop, 'color');
    if (!colorRead.ok) return null;
    const color = colorRead.value;
    sig.push(color);
    if (safeIsArray(color)) {
      sig.push(color.length, color[0], color[1], color[2], color[3], undefined);
    } else if (color && typeof color === 'object') {
      sig.push(color.r, color.g, color.b, color.a, 1);
    } else {
      sig.push(undefined, undefined, undefined, undefined, undefined);
    }
  }
  return sig;
}

function cloneAdaptedLayerForReturn(value) {
  try {
    const item = { ...value };
    if (item.backgroundRepeat && typeof item.backgroundRepeat === 'object') {
      item.backgroundRepeat = { ...item.backgroundRepeat };
    }
    if (item.type === 'gradient' && Array.isArray(item.conicStops)) {
      item.conicStops = item.conicStops.map((stop) => (
        stop && typeof stop === 'object'
          ? { ...stop, ...(Array.isArray(stop.color) ? { color: stop.color.slice() } : {}) }
          : stop
      ));
      if (item.gradient && typeof item.gradient === 'object') {
        item.gradient = { ...item.gradient };
        if (Array.isArray(item.gradient.stops)) {
          item.gradient.stops = item.gradient.stops.map((stop) => {
            if (!stop || typeof stop !== 'object') return stop;
            const next = { ...stop };
            if (Array.isArray(next.color)) next.color = next.color.slice();
            return next;
          });
        }
      }
    }
    return item;
  } catch {
    return value;
  }
}

function cloneAdaptedLayersForReturn(cachedResult, ownedFlags) {
  const copy = new Array(cachedResult.length);
  for (let i = 0; i < cachedResult.length; i += 1) {
    const value = cachedResult[i];
    copy[i] = ownedFlags[i] && value && typeof value === 'object' ? cloneAdaptedLayerForReturn(value) : value;
  }
  return copy;
}

export function adaptBackgroundLayersForPaint(layers, vars) {
  if (!safeIsArray(layers)) return layers;
  if (vars !== undefined && vars !== null) return computeAdaptBackgroundLayersForPaint(layers, vars);
  const cached = adaptLayersCache.get(layers);
  if (cached !== undefined) {
    try {
      if (layers.length === cached.length) {
        const sigs = new Array(cached.length);
        let hit = true;
        for (let i = 0; i < cached.length; i += 1) {
          const read = safeGet(layers, i);
          if (!read.ok || (sigs[i] = readAdaptLayerSignature(read.value)) === null) { hit = false; break; }
          const prevSig = cached.sigs[i];
          if (prevSig.length !== sigs[i].length) { hit = false; break; }
          for (let k = 0; k < prevSig.length; k += 1) {
            if (!Object.is(prevSig[k], sigs[i][k])) { hit = false; break; }
          }
          if (!hit) break;
        }
        if (hit) {
          return cached.unchanged ? layers : cloneAdaptedLayersForReturn(cached.result, cached.owned);
        }
      }
    } catch {
      // fall through to fresh computation
    }
  }
  const result = computeAdaptBackgroundLayersForPaint(layers, vars);
  try {
    const length = layers.length;
    if (typeof length === 'number' && length >= 0 && length <= ADAPT_LAYERS_MAX_ITEMS) {
      const sigs = new Array(length);
      let ok = true;
      for (let i = 0; i < length; i += 1) {
        const read = safeGet(layers, i);
        if (!read.ok || (sigs[i] = readAdaptLayerSignature(read.value)) === null) { ok = false; break; }
      }
      if (ok) {
        const unchanged = result === layers;
        const owned = unchanged ? null : result.map((value) => (
          Boolean(value && typeof value === 'object' && !layers.includes(value))
        ));
        const cachedResult = unchanged ? null : cloneAdaptedLayersForReturn(result, owned);
        if (adaptLayersCache.size >= ADAPT_LAYERS_CACHE_LIMIT) {
          adaptLayersCache.delete(adaptLayersCache.keys().next().value);
        }
        adaptLayersCache.set(layers, { length, sigs, result: cachedResult, unchanged, owned });
      }
    }
  } catch {
    // caching is best-effort; never let bookkeeping change the return value
  }
  return result;
}

function computeAdaptBackgroundLayersForPaint(layers, vars) {
  if (!safeIsArray(layers)) return layers;
  let length;
  try {
    length = layers.length;
  } catch {
    return [{ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }];
  }
  let out = null;
  let skipIndices = null;
  const materialize = (upto) => {
    if (out !== null) return;
    out = [];
    for (let j = 0; j < upto; j += 1) {
      const prior = safeGet(layers, j);
      if (!prior.ok) {
        out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
        continue;
      }
      if (!prior.value || typeof prior.value !== 'object') {
        out.push(prior.value);
        continue;
      }
      // M974: a readable conic layer ahead of the rewrite trigger must
      // still become its paintable copy; a hostile one degrades per-layer
      // (index kept) instead of riding through unadapted.
      const priorClass = classifyBackgroundLayer(prior.value);
      if (priorClass === 'hostile') {
        needsConicStamp = true;
        out.push(unsupportedMarker(prior.value));
        continue;
      }
      if (priorClass === 'conic') {
        const priorPaintable = paintableConicLayer(prior.value, vars);
        if (priorPaintable !== null) {
          // HOT3: already fully conic-stamped; skip the redundant re-stamp
          // pass (`attachConicParamsToLayersSkipping`).
          if (skipIndices === null) skipIndices = [];
          skipIndices.push(j);
          out.push(priorPaintable);
          continue;
        }
        needsConicStamp = true;
        out.push(unsupportedMarker(prior.value));
        continue;
      }
      const priorType = safeGet(prior.value, 'type');
      if (priorType.ok && priorType.value === CONIC_PAINT_UNSUPPORTED_TYPE) needsConicStamp = true;
      const priorRepeat = normalizeBackgroundRepeatEntry(prior.value);
      if (priorRepeat !== null) {
        try {
          out.push({ ...prior.value, backgroundRepeat: priorRepeat });
          continue;
        } catch {
          // spread hostile: keep the original layer (flags stay readable
          // through its own carrier fields)
        }
      }
      out.push(prior.value);
    }
  };
  let needsConicStamp = false;
  for (let i = 0; i < length; i += 1) {
    const layer = safeGet(layers, i);
    if (!layer.ok) {
      materialize(i);
      needsConicStamp = true;
      out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
      continue;
    }
    const classification = classifyBackgroundLayer(layer.value);
    if (classification === 'hostile') {
      materialize(i);
      needsConicStamp = true;
      out.push(unsupportedMarker(layer.value));
      continue;
    }
    if (classification === 'conic') {
      // M974: readable conic layers paint through M900; only a conic layer
      // with no readable stops stays fail-closed as the marker.
      const paintable = layer.value && typeof layer.value === 'object'
        ? paintableConicLayer(layer.value, vars)
        : null;
      if (paintable === null) {
        materialize(i);
        needsConicStamp = true;
        out.push(unsupportedMarker(layer.value));
        continue;
      }
      materialize(i);
      if (skipIndices === null) skipIndices = [];
      skipIndices.push(i);
      out.push(paintable);
      continue;
    }
    if (layer.value && typeof layer.value === 'object') {
      const typeRead = safeGet(layer.value, 'type');
      if (typeRead.ok && typeRead.value === CONIC_PAINT_UNSUPPORTED_TYPE) needsConicStamp = true;
    }
    // M935: a non-conic layer carrying a repeat carrier is stamped with its
    // normalized flags (copy-on-write); layers without one keep the
    // by-reference fast path exactly as before.
    const repeat = layer.value && typeof layer.value === 'object'
      ? normalizeBackgroundRepeatEntry(layer.value)
      : null;
    if (repeat !== null) {
      materialize(i);
      try {
        out.push({ ...layer.value, backgroundRepeat: repeat });
      } catch {
        out.push(layer.value);
      }
      continue;
    }
    if (out !== null) out.push(layer.value);
  }
  return out === null
    ? layers
    : needsConicStamp ? attachConicParamsToLayersSkipping(out, vars, skipIndices) : out;
}

/**
 * Adapt a BoxExtras record for paint: rewrite its `backgroundLayers` list
 * (or the `background_layers` alias the runtime normalizer also reads) with
 * `adaptBackgroundLayersForPaint`. Records carrying no layer list, or a list
 * needing no rewrite, are returned by reference unchanged; rewritten records
 * are shallow copies with the alias removed so the unadapted alias can never
 * win downstream. A record that cannot even be inspected (throwing getters
 * during the copy) yields null (no extras), mirroring the runtime's
 * provider-error handling. Never throws.
 *
 * @param {*} extras
 * @returns {*}
 */
export function adaptBoxExtrasForPaint(extras, vars) {
  if (!extras || typeof extras !== 'object' || safeIsArray(extras)) return extras;
  const primary = safeGet(extras, 'backgroundLayers');
  if (!primary.ok) return null;
  const alias = safeGet(extras, 'background_layers');
  if (!alias.ok) return null;
  const primaryLayers = primary.value !== undefined && primary.value !== null ? primary.value : alias.value;
  if (!safeIsArray(primaryLayers)) return extras;
  const adapted = adaptBackgroundLayersForPaint(primaryLayers, vars);
  if (adapted === primaryLayers) return extras;
  try {
    const copy = { ...extras };
    delete copy.background_layers;
    copy.backgroundLayers = adapted;
    return copy;
  } catch {
    return null;
  }
}
