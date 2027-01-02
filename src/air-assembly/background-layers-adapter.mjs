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
 * M724 hardening (paint-boundary fail-safety):
 * - A layer is conic-risk when ANY of its gradient kind carriers (`type`,
 *   `kind`, `gradientType`) reads as `'conic'` (case/whitespace-insensitive).
 *   The render plan resolves `kind` before `type`, so a shadowed
 *   `{ type: 'linear', kind: 'conic' }` layer would otherwise still paint
 *   (as linear) even though an earlier carrier declares conic.
 * - ADR-037 zero fault tolerance: property reads, layer spreads, proxy/array
 *   checks and `vars` lookups never swallow exceptions into markers, empty
 *   lists or unchanged pass-through values. Any throwing getter, revoked
 *   proxy, or throwing `vars` callback fails closed immediately by throwing
 *   `BackgroundLayerAdapterError` with a stable UPPER_SNAKE `.code` and the
 *   original exception on `.cause`. `attachConicParamsToLayers` and the
 *   entry points below honor the same single fail-closed path.
 * - `adaptBoxExtrasForPaint` applies the same adaptation to a BoxExtras record's
 *   `backgroundLayers` (and its `background_layers` alias, including when
 *   the primary field is present but null): the render plan
 *   also consumes layer lists carried on normalized styles fed from box
 *   extras, so guarding only the `getBackgroundLayers` provider left that
 *   path able to paint conic as linear. Records without conic layers are
 *   returned by reference unchanged; throwing getters fail closed.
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
 * unsupported marker is now only for malformed conic grammar (no stops at
 * all): those still become `{ type: 'conic-gradient', gradient: original }`
 * markers and never paint as linear. Throwing getters, revoked proxies and
 * throwing `vars` lookups throw `BackgroundLayerAdapterError` (`code`
 * `ERR_BACKGROUND_LAYER_ADAPTER`, original error in `cause`) instead of
 * being converted to markers or pass-through values.
 * `attachConicParamsToLayers` keeps its M899 marker-stamping contract for
 * direct callers on grammar-valid inputs.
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

class BackgroundLayerAdapterError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'BackgroundLayerAdapterError';
    this.code = 'ERR_BACKGROUND_LAYER_ADAPTER';
  }
}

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
// CSS in the frame path. Exceptions fail closed (never swallowed).

/**
 * Split a CSS background layer list on top-level commas only: commas
 * nested inside parentheses (gradients, `rgba()`, `url(...)`, `calc()`, …)
 * or inside single/double quotes never split, and a backslash escape
 * inside quotes protects the following character. Mirrors
 * `air-style/value-tokenize.mjs` `splitTopLevel(text, ',')` (kept local so this adapter
 * stays dependency-free for its input boundary tests). Returns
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
 * leaving trailing layers undefined. An empty/absent list uses
 * `fallback` (called with the index) for every layer; a non-positive or
 * non-integer `layerCount` yields `[]`. Never returns a shorter array
 * than `layerCount` when `layerCount > 0` — the exact failure mode of
 * indexing a short list directly (`list[i]` → `undefined`).
 * Throwing length/element getters or `fallback` callbacks propagate as
 * `BackgroundLayerAdapterError` with `cause`.
 *
 * @param {Array<*>|*} list
 * @param {*} layerCount
 * @param {function(number): *} [fallback]
 * @returns {Array<*>}
 */
export function cycleBackgroundLayerList(list, layerCount, fallback) {
  const count = typeof layerCount === 'number' && Number.isFinite(layerCount)
    && layerCount > 0 ? Math.floor(layerCount) : 0;
  if (count === 0) return [];
  const length = readIsArray(list, 'cycle list Array.isArray failed') ? readProp(list, 'length', 'cycle list length read failed') : 0;
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    if (length > 0) {
      try {
        out[i] = list[i % length];
      } catch (err) {
        throw failClosed('cycle list element read failed', err);
      }
    } else {
      try {
        out[i] = typeof fallback === 'function' ? fallback(i) : undefined;
      } catch (err) {
        throw failClosed('cycle list fallback callback failed', err);
      }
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
  const count = typeof layerCount === 'number' && Number.isFinite(layerCount)
    && layerCount > 0 ? Math.floor(layerCount) : 0;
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

function failClosed(message, cause) {
  if (cause instanceof BackgroundLayerAdapterError) return cause;
  return new BackgroundLayerAdapterError(message, { cause });
}

function readProp(obj, key, message) {
  try {
    return obj[key];
  } catch (err) {
    throw failClosed(message, err);
  }
}

function readIsArray(value, message) {
  try {
    return Array.isArray(value);
  } catch (err) {
    throw failClosed(message, err);
  }
}

function isConicKindValue(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'conic';
}

// Classify one layer (property reads throw `BackgroundLayerAdapterError`):
//   'conic'   - a gradient layer declaring conic on any kind carrier
//   'other'   - anything else (linear/radial/url/invalid shapes pass through;
//               the render plan already marks non-gradient/non-url entries
//               metadata-only, so only conic coercion needs this guard)
function classifyBackgroundLayer(layer) {
  if (!layer || typeof layer !== 'object') return 'other';
  const type = readProp(layer, 'type', 'background layer type read failed');
  if (type !== 'gradient') return 'other';
  const gradient = readProp(layer, 'gradient', 'background layer gradient read failed');
  if (!gradient || typeof gradient !== 'object') return 'other';
  for (const field of GRADIENT_KIND_FIELDS) {
    const kind = readProp(gradient, field, 'background gradient kind read failed');
    if (isConicKindValue(kind)) return 'conic';
  }
  return 'other';
}

/**
 * True for a resolver background layer carrying a conic gradient
 * (`{ type: 'gradient', gradient: { type|kind: 'conic', ... } }`). Any kind
 * carrier declaring `'conic'` counts (see module header). Throwing property
 * getters or revoked proxies fail closed by throwing
 * `BackgroundLayerAdapterError` (with `cause`).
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
// present. Throwing getters fail closed (`BackgroundLayerAdapterError`).
export function normalizeBackgroundRepeatEntry(layer) {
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
    const rawX = readProp(raw, 'x', 'backgroundRepeat.x read failed');
    const rawY = readProp(raw, 'y', 'backgroundRepeat.y read failed');
    // HOT20: single-axis keyword map replaces trim/lowercase/has chain per axis.
    const axis = (value) => {
      if (typeof value !== 'string') return null;
      return BG_REPEAT_AXIS_CANONICAL.get(value.trim().toLowerCase()) ?? null;
    };
    const x = axis(rawX);
    const y = axis(rawY);
    if (x === null && y === null) return null;
    if (rawX === undefined || rawX === null || rawY === undefined || rawY === null) {
      return { x: x || y, y: y || x };
    }
    // M1039: a bogus axis uses the CSS initial (`repeat`, per
    // `background-geometry.parseBackgroundRepeatEntry`/`coerceRepeatEntry`),
    // never copying the sibling axis.
    return { x: x || 'repeat', y: y || 'repeat' };
  };
  for (const field of ['backgroundRepeat', 'repeatX', 'repeatString']) {
    const value = readProp(layer, field, `layer.${field} read failed`);
    const normalized = axisRecord(value) || fromString(value);
    if (normalized) return normalized;
  }
  const repeatValue = readProp(layer, 'repeat', 'layer.repeat read failed');
  if (typeof repeatValue === 'boolean') {
    return repeatValue ? { x: 'repeat', y: 'repeat' } : { x: 'no-repeat', y: 'no-repeat' };
  }
  const fromRepeat = fromString(repeatValue) || axisRecord(repeatValue);
  if (fromRepeat) return fromRepeat;
  const geometry = readProp(layer, 'backgroundGeometry', 'layer.backgroundGeometry read failed');
  if (geometry && typeof geometry === 'object') {
    const geomRepeat = readProp(geometry, 'repeat', 'backgroundGeometry.repeat read failed');
    const normalized = axisRecord(geomRepeat) || fromString(geomRepeat);
    if (normalized) return normalized;
  }
  return null;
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
    const value = readProp(layer, field, `layer.${field} read failed`);
    if (value !== undefined) carriers[field] = value;
  }
  return carriers;
}

function spreadLayer(layer) {
  try {
    return { ...layer };
  } catch (err) {
    throw failClosed('background layer spread failed', err);
  }
}

function unsupportedMarker(layer) {
  const gradient = readProp(layer, 'gradient', 'layer.gradient read failed');
  const repeat = normalizeBackgroundRepeatEntry(layer);
  return {
    ...layerGeometryCarriers(layer),
    type: CONIC_PAINT_UNSUPPORTED_TYPE,
    gradient: gradient && typeof gradient === 'object' ? gradient : null,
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
// gradient has no stops at all (malformed conic grammar marker). Throwing
// getters, spreads, or `vars` lookups fail closed (`BackgroundLayerAdapterError`).
function paintableConicLayer(layer, vars) {
  if (!layer || typeof layer !== 'object') return null;
  const gradient = readProp(layer, 'gradient', 'layer.gradient read failed');
  if (!gradient || typeof gradient !== 'object') return null;
  const offsets = conicStopOffsets(gradient, vars);
  if (offsets.length === 0) return null;
  const stopsValue = readProp(gradient, 'stops', 'gradient.stops read failed');
  const rawStops = readIsArray(stopsValue, 'gradient.stops Array.isArray failed') ? stopsValue : [];
  const stops = offsets.map((offset, index) => {
    const stop = readProp(rawStops, index, 'gradient.stops entry read failed');
    return { offset, color: conicStopColor(stop) };
  });
  let angle = null;
  const numericCarrier = (field) => {
    const value = readProp(gradient, field, `gradient.${field} read failed`);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return null;
  };
  angle = numericCarrier('angle');
  if (angle === null) angle = numericCarrier('fromAngleDeg');
  if (angle === null) angle = numericCarrier('angleDeg');
  if (angle === null) {
    const raw = readProp(gradient, 'from', 'gradient.from read failed');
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
  const rawDescriptor = readProp(gradient, 'descriptor', 'gradient.descriptor read failed');
  const descriptor = typeof rawDescriptor === 'string' ? rawDescriptor : null;
  const repeat = normalizeBackgroundRepeatEntry(layer);
  const conicStops = stops.map((stop) => ({ offset: stop.offset, color: stop.color.slice() }));
  // M1361: spread the authored layer first so its own geometry carriers
  // (size/position/origin/clip/backgroundGeometry/…) survive the conic
  // rewrite; the structured conic fields below win on their own keys.
  const authored = spreadLayer(layer);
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
// for its input boundary tests). Mirrors conicStopOffset there:
// numeric position/offset, '%'/'deg'/'turn' string tokens (incl. a bare
// var(--name[, fallback]) resolved through `vars`), and {value, unit}
// percent/angle lengths fold to fractions; px/em length stops stay null.
function concreteConicStopOffset(stop, vars) {
  const lookup = (name) => {
    try {
      if (vars instanceof Map) return vars.has(name) ? vars.get(name) : undefined;
      if (typeof vars === 'function') return vars(name);
      if (vars && typeof vars === 'object') return vars[name];
    } catch (err) {
      throw failClosed('conic stop vars lookup failed', err);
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
        try {
          text = String(raw).trim();
        } catch (err) {
          throw failClosed('conic stop var value string conversion failed', err);
        }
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
      const value = readProp(candidate, 'value', 'conic stop value read failed');
      const rawUnit = readProp(candidate, 'unit', 'conic stop unit read failed');
      const unit = typeof rawUnit === 'string' ? rawUnit.toLowerCase() : null;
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
    const candidate = readProp(stop, field, `conic stop.${field} read failed`);
    const offset = fromCandidate(candidate);
    if (offset !== null) return offset;
  }
  return null;
}

function conicStopOffsets(gradient, vars) {
  const stops = readProp(gradient, 'stops', 'gradient.stops read failed');
  if (!readIsArray(stops, 'gradient.stops Array.isArray failed')) return [];
  const rawLength = readProp(stops, 'length', 'stops.length read failed');
  const length = typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0;
  const offsets = [];
  for (let index = 0; index < length; index += 1) {
    const stop = readProp(stops, index, 'stops entry read failed');
    if (!stop || typeof stop !== 'object') {
      offsets.push(null);
      continue;
    }
    offsets.push(concreteConicStopOffset(stop, vars));
  }
  return offsets;
}

function conicStopColor(stop) {
  let color = [0, 0, 0, 1];
  if (!stop || typeof stop !== 'object') return color;
  const raw = readProp(stop, 'color', 'stop.color read failed');
  const channel = (value, fallback) => {
    let n;
    try {
      n = typeof value === 'number' ? value : Number(value);
    } catch (err) {
      throw failClosed('conic stop color channel conversion failed', err);
    }
    if (!Number.isFinite(n)) return fallback;
    return Math.min(1, Math.max(0, n));
  };
  if (readIsArray(raw, 'stop.color Array.isArray failed')) {
    // M974: the paintable conic copy carries `[r,g,b,a]` array colors;
    // re-stamping it must keep them instead of degrading to opaque black.
    return [
      channel(readProp(raw, 0, 'stop.color[0] read failed'), 0),
      channel(readProp(raw, 1, 'stop.color[1] read failed'), 0),
      channel(readProp(raw, 2, 'stop.color[2] read failed'), 0),
      channel(readProp(raw, 3, 'stop.color[3] read failed'), 1),
    ];
  }
  if (raw && typeof raw === 'object') {
    color = [
      channel(readProp(raw, 'r', 'stop.color.r read failed'), 0),
      channel(readProp(raw, 'g', 'stop.color.g read failed'), 0),
      channel(readProp(raw, 'b', 'stop.color.b read failed'), 0),
      channel(readProp(raw, 'a', 'stop.color.a read failed'), 1),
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
 * Exceptions fail closed (`BackgroundLayerAdapterError` with `cause`).
 *
 * @param {Array<object>|*} layers
 * @param {*} [vars]
 * @returns {Array<object>|*}
 */
export function attachConicParamsToLayers(layers, vars) {
  return attachConicParamsToLayersSkipping(layers, vars, null);
}

function attachConicParamsToLayersSkipping(layers, vars, skipIndices) {
  if (!readIsArray(layers, 'layers Array.isArray failed')) return layers;
  const length = readProp(layers, 'length', 'layers.length read failed');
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
        out.push(readProp(layers, j, 'layers entry read failed'));
        continue;
      }
      out.push(readProp(layers, j, 'layers entry read failed'));
    }
  };
  for (let i = 0; i < length; i += 1) {
    if (skipCursor < skipCount && skipIndices[skipCursor] === i) {
      skipCursor += 1;
      if (out !== null) out.push(readProp(layers, i, 'layers entry read failed'));
      continue;
    }
    const layer = readProp(layers, i, 'layers entry read failed');
    if (!layer || typeof layer !== 'object') {
      if (out !== null) out.push(layer);
      continue;
    }
    const type = readProp(layer, 'type', 'layer.type read failed');
    const gradient = readProp(layer, 'gradient', 'layer.gradient read failed');
    const isMarker = type === CONIC_PAINT_UNSUPPORTED_TYPE;
    const isConicGradient = type === 'gradient' && gradient && typeof gradient === 'object'
      && GRADIENT_KIND_FIELDS.some((field) => isConicKindValue(readProp(gradient, field, 'gradient kind read failed')));
    if (!isMarker && !isConicGradient) {
      if (out !== null) out.push(layer);
      continue;
    }
    if (!gradient || typeof gradient !== 'object') {
      if (out !== null) out.push(layer);
      continue;
    }
    const offsets = conicStopOffsets(gradient, vars);
    const stopsValue = readProp(gradient, 'stops', 'gradient.stops read failed');
    const rawStops = readIsArray(stopsValue, 'gradient.stops Array.isArray failed') ? stopsValue : [];
    const conicStops = offsets.map((offset, index) => {
      const stop = readProp(rawStops, index, 'stops entry read failed');
      return { offset, color: conicStopColor(stop) };
    });
    if (conicStops.length === 0) {
      const repeatOnly = normalizeBackgroundRepeatEntry(layer);
      if (repeatOnly !== null) {
        ensureOut(i);
        out.push({ ...spreadLayer(layer), backgroundRepeat: repeatOnly });
      } else if (out !== null) {
        out.push(layer);
      }
      continue;
    }
    const repeat = normalizeBackgroundRepeatEntry(layer);
    ensureOut(i);
    out.push({
      ...spreadLayer(layer),
      conicStops,
      ...(repeat ? { backgroundRepeat: repeat } : {}),
      ...(offsets.some((offset) => offset !== null) ? { conicResolved: true } : {}),
    });
  }
  return out === null ? layers : out;
}

/**
 * Convert a resolver background layer list into a paint-safe list for the
 * runtime render plan. Readable conic gradient layers pass through as
 * structured paintable conic layers carrying concrete `conicStops`
 * (M974; the runtime linear emission is converted to the M900 conic paint
 * item at the assembly draw boundary); malformed conic layers (no stops)
 * become unsupported metadata-only markers; all other layers are passed
 * through untouched. Never mutates the input list. Throwing getters,
 * revoked proxies, failed spreads or throwing `vars` callbacks fail closed
 * by throwing `BackgroundLayerAdapterError` (`code: 'ERR_BACKGROUND_LAYER_ADAPTER'`)
 * with the original error on `cause`.
 *
 * @param {Array<object>|null|undefined} layers
 * @param {*} [vars]
 * @returns {Array<object>|null|undefined} new list when a layer was rewritten, otherwise the input
 */
export function adaptBackgroundLayersForPaint(layers, vars) {
  if (!readIsArray(layers, 'layers Array.isArray failed')) return layers;
  const length = readProp(layers, 'length', 'layers.length read failed');
  let out = null;
  let skipIndices = null;
  let needsConicStamp = false;
  const materialize = (upto) => {
    if (out !== null) return;
    out = [];
    for (let j = 0; j < upto; j += 1) {
      const priorValue = readProp(layers, j, 'layers entry read failed');
      if (!priorValue || typeof priorValue !== 'object') {
        out.push(priorValue);
        continue;
      }
      // M974: a readable conic layer ahead of the rewrite trigger must
      // still become its paintable copy.
      const priorClass = classifyBackgroundLayer(priorValue);
      if (priorClass === 'conic') {
        const priorPaintable = paintableConicLayer(priorValue, vars);
        if (priorPaintable !== null) {
          // HOT3: already fully conic-stamped; skip the redundant re-stamp
          // pass (`attachConicParamsToLayersSkipping`).
          if (skipIndices === null) skipIndices = [];
          skipIndices.push(j);
          out.push(priorPaintable);
          continue;
        }
        needsConicStamp = true;
        out.push(unsupportedMarker(priorValue));
        continue;
      }
      const priorType = readProp(priorValue, 'type', 'layer.type read failed');
      if (priorType === CONIC_PAINT_UNSUPPORTED_TYPE) needsConicStamp = true;
      const priorRepeat = normalizeBackgroundRepeatEntry(priorValue);
      if (priorRepeat !== null) {
        out.push({ ...spreadLayer(priorValue), backgroundRepeat: priorRepeat });
        continue;
      }
      out.push(priorValue);
    }
  };
  for (let i = 0; i < length; i += 1) {
    const layerValue = readProp(layers, i, 'layers entry read failed');
    const classification = classifyBackgroundLayer(layerValue);
    if (classification === 'conic') {
      // M974: readable conic layers paint through M900; only a conic layer
      // with no stops stays as the unsupported grammar marker.
      const paintable = layerValue && typeof layerValue === 'object'
        ? paintableConicLayer(layerValue, vars)
        : null;
      if (paintable === null) {
        materialize(i);
        needsConicStamp = true;
        out.push(unsupportedMarker(layerValue));
        continue;
      }
      materialize(i);
      if (skipIndices === null) skipIndices = [];
      skipIndices.push(i);
      out.push(paintable);
      continue;
    }
    if (layerValue && typeof layerValue === 'object') {
      const typeValue = readProp(layerValue, 'type', 'layer.type read failed');
      if (typeValue === CONIC_PAINT_UNSUPPORTED_TYPE) needsConicStamp = true;
    }
    // M935: a non-conic layer carrying a repeat carrier is stamped with its
    // normalized flags (copy-on-write); layers without one keep the
    // by-reference fast path exactly as before.
    const repeat = layerValue && typeof layerValue === 'object'
      ? normalizeBackgroundRepeatEntry(layerValue)
      : null;
    if (repeat !== null) {
      materialize(i);
      out.push({ ...spreadLayer(layerValue), backgroundRepeat: repeat });
      continue;
    }
    if (out !== null) out.push(layerValue);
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
 * win downstream. Throwing getters or failed copies fail closed by throwing
 * `BackgroundLayerAdapterError` (with `cause`).
 *
 * @param {*} extras
 * @param {*} [vars]
 * @returns {*}
 */
export function adaptBoxExtrasForPaint(extras, vars) {
  if (!extras || typeof extras !== 'object' || readIsArray(extras, 'extras Array.isArray failed')) return extras;
  const primaryValue = readProp(extras, 'backgroundLayers', 'extras.backgroundLayers read failed');
  const aliasValue = readProp(extras, 'background_layers', 'extras.background_layers read failed');
  const primaryLayers = primaryValue !== undefined && primaryValue !== null ? primaryValue : aliasValue;
  if (!readIsArray(primaryLayers, 'backgroundLayers Array.isArray failed')) return extras;
  const adapted = adaptBackgroundLayersForPaint(primaryLayers, vars);
  if (adapted === primaryLayers) return extras;
  try {
    const copy = { ...extras };
    delete copy.background_layers;
    copy.backgroundLayers = adapted;
    return copy;
  } catch (err) {
    throw failClosed('BoxExtras copy failed', err);
  }
}
