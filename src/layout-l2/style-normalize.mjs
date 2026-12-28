import { STYLE_FIELD_KEYS, normalizeStyle, normalizeTextBundle } from '../lk2/frame.mjs';
import { computeStyleFontMetricsId } from '../lk2/style-font-id.mjs';

const STYLE_KEY_SET = new Set(STYLE_FIELD_KEYS);

const LENGTH_KEYS = new Set([
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'top', 'right', 'bottom', 'left', 'fontSize', 'letterSpacing', 'wordSpacing',
  'textIndent', 'rowGap', 'columnGap', 'gap', 'flexBasis', 'columnWidth', 'borderSpacing', 'chWidth',
]);

const UNITLESS_NUMBER_KEYS = new Set([
  'flexGrow', 'flexShrink', 'order', 'opacity', 'zIndex', 'columnCount', 'aspectRatio', 'webkitLineClamp',
]);

const NON_LAYOUT_PROPS = new Set([
  'opacity', 'visibility', 'zIndex', 'z-index',
  'color', 'background', 'backgroundColor', 'background-color',
  'borderColor', 'border-color', 'boxShadow', 'box-shadow',
  'transform', 'translate', 'rotate', 'scale', 'filter',
  'willChange', 'will-change', 'transition', 'animation', 'pointerEvents', 'pointer-events',
]);

export const PAINT_ONLY_STYLE_KEYS = Object.freeze(Array.from(NON_LAYOUT_PROPS).sort());

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

function kebabToCamel(name) {
  return String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function safeString(value) {
  try {
    return String(value);
  } catch {
    return '';
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function resolveRootPx(candidate, fallback = 16) {
  let value;
  try {
    value = Number(candidate);
  } catch {
    return fallback;
  }
  if (Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function resolveMetricsRev(candidate, fallback = 0) {
  if (Number.isInteger(candidate) && candidate >= 0 && candidate <= 0xffffffff) return candidate >>> 0;
  return fallback;
}

function isValidNodeId(value) {
  return Number.isInteger(value) && value >= 1 && value <= 0xfffffffe;
}

export function normalizeCssPropName(name) {
  if (typeof name !== 'string' || name.length === 0) return typeof name === 'string' ? name : safeString(name || '');
  if (name.startsWith('--')) return name;
  const camel = name.includes('-') ? kebabToCamel(name) : name;
  if (STYLE_KEY_SET.has(camel)) return camel;
  if (STYLE_KEY_SET.has(name)) return name;
  return camel;
}

export function isLayoutStyleProp(prop) {
  let key;
  try {
    key = normalizeCssPropName(prop);
  } catch {
    return false;
  }
  if (NON_LAYOUT_PROPS.has(key)) return false;
  if (typeof prop === 'string' && NON_LAYOUT_PROPS.has(prop)) return false;
  if (key.startsWith('--')) return false;
  return STYLE_KEY_SET.has(key);
}

export function formatStyleValue(key, value, rootPx = 16) {
  if (value === null || value === undefined || value === '') return value === '' ? undefined : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const num = Object.is(value, -0) ? 0 : value;
    if (key === 'lineHeight') return num >= 4 ? `${num}px` : String(num);
    if (key === 'aspectRatio') return String(num);
    if (UNITLESS_NUMBER_KEYS.has(key)) return String(num);
    if (LENGTH_KEYS.has(key)) return `${num}px`;
    return String(num);
  }
  if (typeof value !== 'string') {
    // Intentional contract change (M1170 review F4): the pre-hardening code
    // String()-coerced any value, so { toString: () => '9px' } or [10] became
    // a kept style value. In-repo callers (layout-l2/descriptor.mjs state,
    // slot and prop-change patches) pass computed/state values that are
    // strings/numbers/booleans/null in practice, and treat `undefined` as
    // "delete the key", so coercible object values here would silently
    // delete a previously-kept prop. Coercion is therefore dropped for
    // non-string/non-number values (objects, arrays, functions, Dates,
    // Symbols, BigInt, null-prototype) instead of throwing on hostile
    // Symbol.toPrimitive/toString. The drop is the safer invariant; no
    // in-repo caller relies on object coercion (audited in descriptor.mjs
    // and layout-l2-own/style.mjs, which has its own separate formatter).
    return undefined;
  }
  const text = value.trim();
  if (text === '') return undefined;
  const lower = text.toLowerCase();
  if (lower.endsWith('rem')) {
    const n = Number(lower.slice(0, -3));
    if (Number.isFinite(n)) {
      const resolved = n * resolveRootPx(rootPx);
      if (Number.isFinite(resolved)) return `${resolved}px`;
    }
  }
  return text;
}

export function normalizeKernelStyle(input = {}, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rootPx = resolveRootPx(safeGet(opts, 'rootPx'), 16);
  const out = {};
  if (!input || typeof input !== 'object') return out;
  let source = input;
  const getPropertyValue = safeGet(input, 'getPropertyValue');
  const values = safeGet(input, '_values');
  if (typeof getPropertyValue === 'function' && values) source = values;
  else if (values && isPlainObject(values)) source = values;
  let rawKeys;
  try {
    rawKeys = Object.keys(source);
  } catch {
    return normalizeStyle(out);
  }
  for (const rawKey of rawKeys) {
    if (rawKey.startsWith('_') || rawKey === 'style' || rawKey === 'cssText' || rawKey === 'computed') continue;
    const key = normalizeCssPropName(rawKey);
    if (key.startsWith('--') || NON_LAYOUT_PROPS.has(key)) continue;
    if (!STYLE_KEY_SET.has(key)) continue;
    let rawValue;
    try {
      rawValue = source[rawKey];
    } catch {
      continue;
    }
    const formatted = formatStyleValue(key, rawValue, rootPx);
    if (formatted === undefined) continue;
    out[key] = formatted;
  }
  return normalizeStyle(out);
}

export function styleFontMetricsId(style) {
  if (!style || typeof style !== 'object') return computeStyleFontMetricsId({});
  try {
    return computeStyleFontMetricsId(style);
  } catch {
    return computeStyleFontMetricsId({});
  }
}

function codePointCount(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function pickFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function estimateTextMetrics(text, style = {}, metricsRev = 0, rootPx = 16) {
  const safeStyle = style && typeof style === 'object' ? style : {};
  const safeRootPx = resolveRootPx(rootPx, 16);
  const safeMetricsRev = resolveMetricsRev(metricsRev, 0);
  const textStr = typeof text === 'string' ? text : safeString(text ?? '');
  const fontSizePx = parseFloat(formatStyleValue('fontSize', safeGet(safeStyle, 'fontSize'), safeRootPx));
  const fontSize = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 16;
  const lineHeightRaw = safeGet(safeStyle, 'lineHeight');
  const rawLh = lineHeightRaw !== undefined ? formatStyleValue('lineHeight', lineHeightRaw, safeRootPx) : undefined;
  const normalLh = rawLh === undefined || rawLh === null || String(rawLh).toLowerCase() === 'normal'
    ? Math.round(fontSize * 1.2 * 100) / 100
    : (String(rawLh).endsWith('px') ? parseFloat(rawLh) : fontSize * Number(rawLh));
  const lineBoxHeight = Number.isFinite(normalLh) && normalLh > 0 ? normalLh : fontSize * 1.2;
  const ascent = Math.fround(lineBoxHeight * 0.8);
  const descent = Math.fround(Math.max(0, lineBoxHeight - ascent));
  const ls = parseFloat(formatStyleValue('letterSpacing', safeGet(safeStyle, 'letterSpacing'), safeRootPx)) || 0;
  const advances = [];
  for (const ch of textStr) advances.push(Math.fround((ch.codePointAt(0) > 0x2e80 ? fontSize : fontSize * 0.5) + ls));
  const width = Math.fround(advances.reduce((a, b) => a + b, 0));
  const textMetrics = {
    width, ascent, descent, normalLineHeight: lineBoxHeight, xHeight: Math.fround(fontSize * 0.5),
    strutAscent: ascent, lineAscent: ascent, lineBoxHeight,
  };
  const fontMetrics = {
    ascent, descent, strutAscent: ascent, normalLineHeight: lineBoxHeight,
    lineAscent: ascent, lineBoxHeight, primaryNormalLineHeight: lineBoxHeight, primaryLineAscent: ascent,
  };
  return { width, advances, textMetrics, fontMetrics, lineBoxHeight, ascent, descent, metricsRev: safeMetricsRev };
}

function safeTextOffset(value, fallback) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value >>> 0 : fallback;
}

function finiteF32(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) return undefined;
  return rounded === 0 ? 0 : rounded;
}

function pickMetricField(source, camel, snake) {
  let value = safeGet(source, camel);
  if (value === undefined && snake) value = safeGet(source, snake);
  return value;
}

// Rebuild a caller/measured metrics object field-by-field so hostile values
// (throwing getters, NaN/Infinity, strings, f32-overflowing numbers) fall
// back to `fallback` instead of surfacing as Lk2EncodeError from lk2's
// normalizeTextBundle. Required fields fall back to 0 and optional fields
// to null only when the fallback has no finite value either. Direct lk2
// callers keep the strict gate; this sanitizer is the buildTextBundle
// public-contract layer, applied uniformly on every path (single-text,
// mixed-inline, empty-text) and to caller fontMetrics.
function sanitizeFontMetricsLike(source, fallback) {
  const src = source && typeof source === 'object' ? source : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const required = (camel, snake) => finiteF32(pickMetricField(src, camel, snake)) ?? finiteF32(pickMetricField(fb, camel, snake)) ?? 0;
  const optional = (camel, snake) => finiteF32(pickMetricField(src, camel, snake)) ?? finiteF32(pickMetricField(fb, camel, snake)) ?? null;
  return {
    ascent: required('ascent'),
    descent: required('descent'),
    strutAscent: required('strutAscent', 'strut_ascent'),
    normalLineHeight: optional('normalLineHeight', 'normal_line_height'),
    lineAscent: required('lineAscent', 'line_ascent'),
    lineBoxHeight: required('lineBoxHeight', 'line_box_height'),
    primaryNormalLineHeight: optional('primaryNormalLineHeight', 'primary_normal_line_height'),
    primaryLineAscent: optional('primaryLineAscent', 'primary_line_ascent'),
  };
}

function sanitizeTextMetricsLike(source, fallback) {
  const src = source && typeof source === 'object' ? source : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const required = (camel, snake) => finiteF32(pickMetricField(src, camel, snake)) ?? finiteF32(pickMetricField(fb, camel, snake)) ?? 0;
  const optional = (camel, snake) => finiteF32(pickMetricField(src, camel, snake)) ?? finiteF32(pickMetricField(fb, camel, snake)) ?? null;
  return {
    width: required('width'),
    ascent: required('ascent'),
    descent: required('descent'),
    normalLineHeight: optional('normalLineHeight', 'normal_line_height'),
    xHeight: required('xHeight', 'x_height'),
    strutAscent: required('strutAscent', 'strut_ascent'),
    lineAscent: required('lineAscent', 'line_ascent'),
    lineBoxHeight: required('lineBoxHeight', 'line_box_height'),
  };
}

// Spread a caller bundle field-by-field, skipping fields whose getters
// throw (and tolerating Proxies whose ownKeys trap throws), instead of
// letting `{ ...bundle }` propagate the hostile error.
function safeSpreadBundle(bundle) {
  const out = {};
  let keys;
  try {
    keys = Object.keys(bundle);
  } catch {
    return out;
  }
  for (const key of keys) {
    try {
      out[key] = bundle[key];
    } catch {
      // Skip the hostile field; lk2 applies its default for the absent key.
    }
  }
  return out;
}

// Bundle passthrough: the in-bundle metricsRev goes through the same u32
// sanitization as options/input rev (an invalid in-bundle rev falls back
// to the caller's rev instead of throwing OUT_OF_RANGE here). Other
// in-bundle fields stay raw by design — lk2 normalizeTextBundle remains
// the strict gate for passthrough bundle contents.
function normalizePassthroughBundle(bundle, fallbackRev) {
  const bundleRevRaw = safeGet(bundle, 'metricsRev');
  const rev = bundleRevRaw !== undefined ? resolveMetricsRev(bundleRevRaw, fallbackRev) : fallbackRev;
  return normalizeTextBundle({ ...safeSpreadBundle(bundle), metricsRev: rev });
}

function isElementEntry(entry) {
  return Boolean(entry)
    && (safeGet(entry, 'kind') === 'element' || safeGet(entry, 'type') === 'element' || safeGet(entry, 'kind') === 1);
}

function textEntryFromMetrics(text, offset, width, advances, tm, fontMetrics) {
  const safeText = typeof text === 'string' ? text : safeString(text ?? '');
  const scalarCount = codePointCount(safeText);
  let adv = null;
  if (advances) {
    try {
      adv = Array.from(advances, (v) => {
        let n;
        try { n = Number(v); } catch { n = NaN; }
        return Math.fround(Number.isFinite(n) ? n : 0);
      });
    } catch {
      adv = null;
    }
  }
  if (!adv || adv.length === 0) {
    const est = estimateTextMetrics(safeText, {}, 0);
    adv = est.advances;
    if (!Number.isFinite(width)) width = est.width;
  }
  while (adv.length < scalarCount) adv.push(0);
  const resolvedWidth = Number.isFinite(width) ? width : adv.slice(0, scalarCount).reduce((a, b) => a + b, 0);
  const safeTm = tm && typeof tm === 'object' ? tm : {};
  const safeFontMetrics = fontMetrics && typeof fontMetrics === 'object' ? fontMetrics : {};
  const finiteOr = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? Math.fround(value) : fallback);
  const tmAscent = safeGet(safeTm, 'ascent');
  const tmDescent = safeGet(safeTm, 'descent');
  const tmStrutAscent = safeGet(safeTm, 'strutAscent');
  const tmLineAscent = safeGet(safeTm, 'lineAscent');
  const tmLineBoxHeight = safeGet(safeTm, 'lineBoxHeight');
  const tmNormalLineHeight = safeGet(safeTm, 'normalLineHeight');
  const tmTrimWidth = safeGet(safeTm, 'trimWidth');
  const tmNaturalLineHeight = safeGet(safeTm, 'naturalLineHeight');
  const fmAscent = safeGet(safeFontMetrics, 'ascent');
  const fmDescent = safeGet(safeFontMetrics, 'descent');
  const fmStrutAscent = safeGet(safeFontMetrics, 'strutAscent');
  const fmLineAscent = safeGet(safeFontMetrics, 'lineAscent');
  const fmLineBoxHeight = safeGet(safeFontMetrics, 'lineBoxHeight');
  const fmNormalLineHeight = safeGet(safeFontMetrics, 'normalLineHeight');
  const ascentFallback = finiteOr(fmAscent, 0);
  const descentFallback = finiteOr(fmDescent, 0);
  const ascent = finiteOr(tmAscent, ascentFallback);
  return {
    kind: 'text',
    width: Math.fround(resolvedWidth),
    ascent,
    descent: finiteOr(tmDescent, descentFallback),
    strutAscent: finiteOr(tmStrutAscent, finiteOr(fmStrutAscent, ascent)),
    lineAscent: finiteOr(tmLineAscent, finiteOr(fmLineAscent, ascent)),
    lineBoxHeight: finiteOr(tmLineBoxHeight, finiteOr(fmLineBoxHeight, finiteOr(tmNormalLineHeight, 0))),
    ...(tmNormalLineHeight != null && Number.isFinite(tmNormalLineHeight) ? { normalLineHeight: tmNormalLineHeight } : {}),
    trimWidth: finiteOr(tmTrimWidth, Math.fround(resolvedWidth)),
    text: safeText,
    textOffset: safeTextOffset(offset, 0),
    advances: adv.slice(0, scalarCount),
    advanceOnly: Boolean(safeGet(safeTm, 'advanceOnly')),
    naturalLineHeight: finiteOr(tmNaturalLineHeight, finiteOr(tmNormalLineHeight, finiteOr(fmNormalLineHeight, finiteOr(fmLineBoxHeight, 0)))),
  };
}

export function buildTextBundle(input = {}, options = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeOptions = options && typeof options === 'object' ? options : {};
  const metricsRev = resolveMetricsRev(safeGet(safeOptions, 'metricsRev'), resolveMetricsRev(safeGet(safeInput, 'metricsRev'), 0));
  const rootPx = resolveRootPx(safeGet(safeOptions, 'rootPx'), 16);

  const inputBundle = safeGet(safeInput, 'bundle');
  const bundleIsObject = inputBundle && typeof inputBundle === 'object';
  if (bundleIsObject && safeGet(safeInput, 'text') === undefined && safeGet(safeInput, 'inline') === undefined) {
    return normalizePassthroughBundle(inputBundle, metricsRev);
  }

  const inputText = safeGet(safeInput, 'text');
  const text = inputText !== undefined
    ? (typeof inputText === 'string' ? inputText : safeString(inputText))
    : (bundleIsObject && safeGet(inputBundle, 'text') !== undefined ? safeString(safeGet(inputBundle, 'text')) : '');
  const style = safeGet(safeInput, 'style') || safeGet(safeOptions, 'style') || {};
  const provider = safeGet(safeOptions, 'fontMetricsProvider') || safeGet(safeInput, 'fontMetricsProvider');

  let measured = null;
  if (typeof provider === 'function') {
    let providerContext = {};
    const rawContext = safeGet(safeOptions, 'providerContext');
    if (rawContext && typeof rawContext === 'object') {
      try { providerContext = { ...rawContext }; } catch { providerContext = {}; }
    }
    measured = provider(text, {
      style,
      metricsRev,
      rootPx,
      node: safeGet(safeOptions, 'node') || null,
      slot: safeGet(safeOptions, 'slot') || null,
      ...providerContext,
    });
  } else if (provider && typeof safeGet(provider, 'measure') === 'function') {
    const measureFn = safeGet(provider, 'measure');
    measured = measureFn.call(provider, text, { style, metricsRev, rootPx });
  }

  const est = estimateTextMetrics(text, style, metricsRev, rootPx);
  const rawFontMetrics = safeGet(safeInput, 'fontMetrics')
    || (measured && safeGet(measured, 'fontMetrics'))
    || est.fontMetrics;
  const fontMetrics = sanitizeFontMetricsLike(rawFontMetrics, est.fontMetrics);

  if (!text) {
    const inputInline = safeGet(safeInput, 'inline');
    const inline = inputInline != null
      ? inputInline
      : (measured && Array.isArray(safeGet(measured, 'inline')) ? safeGet(measured, 'inline') : null);
    const resolveNodeId = safeGet(safeOptions, 'resolveNodeId');
    let resolvedInline = null;
    if (Array.isArray(inline)) {
      resolvedInline = [];
      for (const e of inline) {
        if (!e || (safeGet(e, 'kind') !== 'element' && safeGet(e, 'type') !== 'element' && safeGet(e, 'kind') !== 1)) continue;
        let nodeId;
        try {
          nodeId = safeGet(e, 'nodeId') !== undefined ? safeGet(e, 'nodeId') : (safeGet(e, 'id') !== undefined ? safeGet(e, 'id') : (typeof resolveNodeId === 'function' ? resolveNodeId(safeGet(e, 'path')) : undefined));
        } catch {
          continue;
        }
        if (isValidNodeId(nodeId)) resolvedInline.push({ kind: 'element', nodeId });
      }
    }
    return normalizeTextBundle({
      text: '',
      inline: resolvedInline && resolvedInline.length > 0 ? resolvedInline : null,
      textMetrics: null,
      fontMetrics,
      metricsRev,
    });
  }

  if (bundleIsObject && Array.isArray(safeGet(inputBundle, 'inline'))) {
    return normalizePassthroughBundle(inputBundle, metricsRev);
  }

  const inputInline2 = safeGet(safeInput, 'inline');
  const rawInline = Array.isArray(inputInline2) ? inputInline2
    : (measured && Array.isArray(safeGet(measured, 'inline')) ? safeGet(measured, 'inline') : null);
  const ownMetrics = safeGet(safeInput, 'textMetrics')
    || (measured && (safeGet(measured, 'textMetrics') || safeGet(measured, 'metrics')))
    || null;

  if (rawInline && rawInline.some(isElementEntry)) {
    const normalizedInline = [];
    let textCursor = 0;
    for (const entry of rawInline) {
      if (isElementEntry(entry)) {
        let nodeId;
        try {
          const resolveInline = safeGet(safeOptions, 'resolveNodeId');
          nodeId = safeGet(entry, 'nodeId') !== undefined ? safeGet(entry, 'nodeId') : (safeGet(entry, 'id') !== undefined ? safeGet(entry, 'id') : (typeof resolveInline === 'function' ? resolveInline(safeGet(entry, 'path')) : undefined));
        } catch {
          continue;
        }
        if (isValidNodeId(nodeId)) normalizedInline.push({ kind: 'element', nodeId });
      } else if (entry && typeof entry === 'object' && safeGet(entry, 'text') !== undefined) {
        const rawEntryText = safeGet(entry, 'text');
        const entryText = typeof rawEntryText === 'string' ? rawEntryText : safeString(rawEntryText);
        normalizedInline.push(textEntryFromMetrics(
          entryText,
          safeGet(entry, 'textOffset') !== undefined ? safeGet(entry, 'textOffset') : textCursor,
          safeGet(entry, 'width'),
          safeGet(entry, 'advances'),
          entry,
          fontMetrics,
        ));
        textCursor += entryText.length;
      } else if (typeof entry === 'string' && entry.length > 0) {
        const em = estimateTextMetrics(entry, style, metricsRev, rootPx);
        normalizedInline.push(textEntryFromMetrics(entry, textCursor, em.width, em.advances, em.textMetrics, fontMetrics));
        textCursor += entry.length;
      }
    }
    const computedWidth = Math.fround(normalizedInline.reduce((acc, e) => acc + (e.kind === 'text' ? e.width : 0), 0));
    const computedTextMetrics = {
      width: computedWidth,
      ascent: fontMetrics.ascent,
      descent: fontMetrics.descent,
      normalLineHeight: fontMetrics.normalLineHeight,
      xHeight: est.textMetrics.xHeight,
      strutAscent: fontMetrics.strutAscent,
      lineAscent: fontMetrics.lineAscent,
      lineBoxHeight: fontMetrics.lineBoxHeight,
    };
    const textMetrics = sanitizeTextMetricsLike(ownMetrics, computedTextMetrics);
    return normalizeTextBundle({ text, inline: normalizedInline, textMetrics, fontMetrics, metricsRev });
  }

  let width = ownMetrics && typeof safeGet(ownMetrics, 'width') === 'number' && Number.isFinite(safeGet(ownMetrics, 'width')) ? safeGet(ownMetrics, 'width') : undefined;
  let advances = measured && (safeGet(measured, 'advances') || safeGet(measured, 'pen')?.advances);
  if (width === undefined && advances) {
    try {
      width = Array.from(advances).reduce((a, b) => {
        let n;
        try { n = Number(b); } catch { n = NaN; }
        return a + (Number.isFinite(n) ? n : 0);
      }, 0);
    } catch {
      width = undefined;
    }
  }
  const tm = ownMetrics || est.textMetrics;
  if (width === undefined) width = est.width;
  const inline = [textEntryFromMetrics(text, 0, width, advances || est.advances, tm, fontMetrics)];
  // Missing fields on a partial ownMetrics resolve against the sanitized
  // caller fontMetrics (mirroring the mixed-inline computed fallback), not
  // the estimate — otherwise single-text and mixed-inline disagree, and the
  // top-level textMetrics diverges from the inline entry's own ascent.
  // xHeight has no fontMetrics counterpart, so it comes from the estimate.
  const fallbackTextMetrics = {
    width: finiteF32(width) ?? est.width,
    ascent: fontMetrics.ascent,
    descent: fontMetrics.descent,
    normalLineHeight: fontMetrics.normalLineHeight,
    xHeight: est.textMetrics.xHeight,
    strutAscent: fontMetrics.strutAscent,
    lineAscent: fontMetrics.lineAscent,
    lineBoxHeight: fontMetrics.lineBoxHeight,
  };
  const textMetrics = sanitizeTextMetricsLike(ownMetrics, fallbackTextMetrics);
  return normalizeTextBundle({ text, inline, textMetrics, fontMetrics, metricsRev });
}
