/**
 * Background layer paint adapter (M709, M685 G6 follow-up).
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
 * True conic rendering needs a conic kind in the frozen gradient record and
 * shader (air-runtime / air-render follow-up, outside M709 scope).
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

export const CONIC_PAINT_UNSUPPORTED_TYPE = 'conic-gradient';

/**
 * True for a resolver background layer carrying a conic gradient
 * (`{ type: 'gradient', gradient: { type|kind: 'conic', ... } }`).
 *
 * @param {*} layer
 * @returns {boolean}
 */
export function isConicGradientLayer(layer) {
  if (!layer || typeof layer !== 'object' || layer.type !== 'gradient') return false;
  const gradient = layer.gradient;
  if (!gradient || typeof gradient !== 'object') return false;
  const kind = gradient.type !== undefined
    ? gradient.type
    : (gradient.kind !== undefined ? gradient.kind : gradient.gradientType);
  return typeof kind === 'string' && kind.trim().toLowerCase() === 'conic';
}

/**
 * Convert a resolver background layer list into a paint-safe list for the
 * runtime render plan. Conic gradient layers become unsupported metadata-only
 * markers; all other layers are passed through untouched.
 *
 * @param {Array<object>|null|undefined} layers
 * @returns {Array<object>|null|undefined} new list when conic layers are present, otherwise the input
 */
export function adaptBackgroundLayersForPaint(layers) {
  if (!Array.isArray(layers)) return layers;
  let out = null;
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    if (isConicGradientLayer(layer)) {
      if (out === null) out = layers.slice(0, i);
      out.push({
        type: CONIC_PAINT_UNSUPPORTED_TYPE,
        gradient: layer.gradient,
      });
      continue;
    }
    if (out !== null) out.push(layer);
  }
  return out === null ? layers : out;
}
