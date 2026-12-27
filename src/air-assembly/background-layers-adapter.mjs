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
 * True conic rendering needs a conic kind in the frozen gradient record and
 * shader (air-runtime / air-render follow-up, outside M709/M724 scope).
 *
 * M935: every layer emitted through this adapter carries its
 * `background-repeat` flags as a normalized `backgroundRepeat: {x, y}`
 * record (see `normalizeBackgroundRepeatEntry`), on pass-through layers
 * and on the conic rewrite path alike. Lists whose layers carry no
 * repeat carrier at all keep the M709 by-reference fast path untouched.
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

export const CONIC_PAINT_UNSUPPORTED_TYPE = 'conic-gradient';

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

const BG_REPEAT_STYLES = new Set(['repeat', 'no-repeat', 'repeat-x', 'repeat-y', 'round', 'space']);
const BG_REPEAT_AXIS_KEYWORDS = new Set(['repeat', 'no-repeat', 'round', 'space']);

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
      const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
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
      const axis = (value) => {
        if (typeof value !== 'string') return null;
        const keyword = value.trim().toLowerCase();
        if (keyword === 'repeat-x') return 'repeat';
        if (keyword === 'repeat-y') return 'no-repeat';
        return BG_REPEAT_AXIS_KEYWORDS.has(keyword) ? keyword : null;
      };
      const x = axis(xRead.value);
      const y = axis(yRead.value);
      if (x === null && y === null) return null;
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

function unsupportedMarker(layer) {
  const gradient = safeGet(layer, 'gradient');
  const repeat = normalizeBackgroundRepeatEntry(layer);
  return {
    type: CONIC_PAINT_UNSUPPORTED_TYPE,
    gradient: gradient.ok && gradient.value && typeof gradient.value === 'object' ? gradient.value : null,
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
      const match = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([\s\S]*?))?\s*\)$/i.exec(text);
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
    const angle = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/.exec(text);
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
  try {
    return attachConicParamsToLayersInner(layers, vars);
  } catch {
    return layers;
  }
}

function attachConicParamsToLayersInner(layers, vars) {
  if (!safeIsArray(layers)) return layers;
  let length;
  try {
    length = layers.length;
  } catch {
    return layers;
  }
  if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) return layers;
  let out = null;
  const ensureOut = (upto) => {
    if (out !== null) return;
    out = [];
    for (let j = 0; j < upto; j += 1) {
      const prior = safeGet(layers, j);
      out.push(prior.ok ? prior.value : { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
    }
  };
  for (let i = 0; i < length; i += 1) {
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
 * runtime render plan. Conic gradient layers (and layers that cannot be
 * inspected) become unsupported metadata-only markers; all other layers are
 * passed through untouched. Never throws and never mutates the input list.
 *
 * @param {Array<object>|null|undefined} layers
 * @returns {Array<object>|null|undefined} new list when a layer was rewritten, otherwise the input
 */
export function adaptBackgroundLayersForPaint(layers, vars) {
  if (!safeIsArray(layers)) return layers;
  let length;
  try {
    length = layers.length;
  } catch {
    return [{ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }];
  }
  let out = null;
  const materialize = (upto) => {
    if (out !== null) return;
    out = [];
    for (let j = 0; j < upto; j += 1) {
      const prior = safeGet(layers, j);
      if (!prior.ok || !prior.value || typeof prior.value !== 'object') {
        out.push(prior.ok ? prior.value : { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
        continue;
      }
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
  for (let i = 0; i < length; i += 1) {
    const layer = safeGet(layers, i);
    if (!layer.ok) {
      materialize(i);
      out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
      continue;
    }
    const classification = classifyBackgroundLayer(layer.value);
    if (classification === 'conic' || classification === 'hostile') {
      materialize(i);
      out.push(unsupportedMarker(layer.value));
      continue;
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
  return out === null ? layers : attachConicParamsToLayers(out, vars);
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
