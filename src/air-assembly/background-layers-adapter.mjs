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
 *   through unadapted.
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

function unsupportedMarker(layer) {
  const gradient = safeGet(layer, 'gradient');
  return {
    type: CONIC_PAINT_UNSUPPORTED_TYPE,
    gradient: gradient.ok && gradient.value && typeof gradient.value === 'object' ? gradient.value : null,
  };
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
export function adaptBackgroundLayersForPaint(layers) {
  if (!safeIsArray(layers)) return layers;
  let length;
  try {
    length = layers.length;
  } catch {
    return [{ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }];
  }
  let out = null;
  for (let i = 0; i < length; i += 1) {
    const layer = safeGet(layers, i);
    if (!layer.ok) {
      if (out === null) {
        out = [];
        for (let j = 0; j < i; j += 1) {
          const prior = safeGet(layers, j);
          out.push(prior.ok ? prior.value : { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
        }
      }
      out.push({ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
      continue;
    }
    const classification = classifyBackgroundLayer(layer.value);
    if (classification === 'conic' || classification === 'hostile') {
      if (out === null) {
        out = [];
        for (let j = 0; j < i; j += 1) {
          const prior = safeGet(layers, j);
          out.push(prior.ok ? prior.value : { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
        }
      }
      out.push(unsupportedMarker(layer.value));
      continue;
    }
    if (out !== null) out.push(layer.value);
  }
  return out === null ? layers : out;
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
export function adaptBoxExtrasForPaint(extras) {
  if (!extras || typeof extras !== 'object' || safeIsArray(extras)) return extras;
  const primary = safeGet(extras, 'backgroundLayers');
  if (!primary.ok) return null;
  const alias = safeGet(extras, 'background_layers');
  if (!alias.ok) return null;
  const primaryLayers = primary.value !== undefined && primary.value !== null ? primary.value : alias.value;
  if (!safeIsArray(primaryLayers)) return extras;
  const adapted = adaptBackgroundLayersForPaint(primaryLayers);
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
