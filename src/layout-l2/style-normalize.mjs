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

export function normalizeCssPropName(name) {
  if (typeof name !== 'string' || name.length === 0) return String(name || '');
  if (name.startsWith('--')) return name;
  const camel = name.includes('-') ? kebabToCamel(name) : name;
  if (STYLE_KEY_SET.has(camel)) return camel;
  if (STYLE_KEY_SET.has(name)) return name;
  return camel;
}

export function isLayoutStyleProp(prop) {
  const key = normalizeCssPropName(prop);
  if (NON_LAYOUT_PROPS.has(key) || NON_LAYOUT_PROPS.has(prop)) return false;
  if (key.startsWith('--')) return false;
  return STYLE_KEY_SET.has(key);
}

export function formatStyleValue(key, value, rootPx = 16) {
  if (value === null || value === undefined || value === '') return value === '' ? undefined : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (key === 'lineHeight') return value >= 4 ? `${value}px` : String(value);
    if (key === 'aspectRatio') return String(value);
    if (UNITLESS_NUMBER_KEYS.has(key)) return String(value);
    if (LENGTH_KEYS.has(key)) return `${value}px`;
    return String(value);
  }
  const text = String(value).trim();
  if (text === '') return undefined;
  const lower = text.toLowerCase();
  if (lower.endsWith('rem')) {
    const n = Number(lower.slice(0, -3));
    if (Number.isFinite(n)) return `${n * rootPx}px`;
  }
  return text;
}

export function normalizeKernelStyle(input = {}, options = {}) {
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;
  const out = {};
  if (!input || typeof input !== 'object') return out;
  let source = input;
  if (typeof input.getPropertyValue === 'function' && input._values) source = input._values;
  else if (input._values && isPlainObject(input._values)) source = input._values;
  for (const rawKey of Object.keys(source)) {
    if (rawKey.startsWith('_') || rawKey === 'style' || rawKey === 'cssText' || rawKey === 'computed') continue;
    const key = normalizeCssPropName(rawKey);
    if (key.startsWith('--') || NON_LAYOUT_PROPS.has(key)) continue;
    if (!STYLE_KEY_SET.has(key)) continue;
    const formatted = formatStyleValue(key, source[rawKey], rootPx);
    if (formatted === undefined) continue;
    out[key] = formatted;
  }
  return normalizeStyle(out);
}

export function styleFontMetricsId(style) {
  return computeStyleFontMetricsId(style || {});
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
  const fontSizePx = parseFloat(formatStyleValue('fontSize', style.fontSize, rootPx));
  const fontSize = Number.isFinite(fontSizePx) && fontSizePx > 0 ? fontSizePx : 16;
  const rawLh = style.lineHeight !== undefined ? formatStyleValue('lineHeight', style.lineHeight, rootPx) : undefined;
  const normalLh = rawLh === undefined || rawLh === null || String(rawLh).toLowerCase() === 'normal'
    ? Math.round(fontSize * 1.2 * 100) / 100
    : (String(rawLh).endsWith('px') ? parseFloat(rawLh) : fontSize * Number(rawLh));
  const lineBoxHeight = Number.isFinite(normalLh) && normalLh > 0 ? normalLh : fontSize * 1.2;
  const ascent = Math.fround(lineBoxHeight * 0.8);
  const descent = Math.fround(Math.max(0, lineBoxHeight - ascent));
  const ls = parseFloat(formatStyleValue('letterSpacing', style.letterSpacing, rootPx)) || 0;
  const advances = [];
  for (const ch of text) advances.push(Math.fround((ch.codePointAt(0) > 0x2e80 ? fontSize : fontSize * 0.5) + ls));
  const width = Math.fround(advances.reduce((a, b) => a + b, 0));
  const textMetrics = {
    width, ascent, descent, normalLineHeight: lineBoxHeight, xHeight: Math.fround(fontSize * 0.5),
    strutAscent: ascent, lineAscent: ascent, lineBoxHeight,
  };
  const fontMetrics = {
    ascent, descent, strutAscent: ascent, normalLineHeight: lineBoxHeight,
    lineAscent: ascent, lineBoxHeight, primaryNormalLineHeight: lineBoxHeight, primaryLineAscent: ascent,
  };
  return { width, advances, textMetrics, fontMetrics, lineBoxHeight, ascent, descent, metricsRev };
}

function textEntryFromMetrics(text, offset, width, advances, tm, fontMetrics) {
  const scalarCount = codePointCount(text);
  let adv = advances ? Array.from(advances, (v) => Math.fround(Number(v) || 0)) : null;
  if (!adv || adv.length === 0) {
    const est = estimateTextMetrics(text, {}, 0);
    adv = est.advances;
    if (!Number.isFinite(width)) width = est.width;
  }
  while (adv.length < scalarCount) adv.push(0);
  const resolvedWidth = Number.isFinite(width) ? width : adv.slice(0, scalarCount).reduce((a, b) => a + b, 0);
  return {
    kind: 'text',
    width: Math.fround(resolvedWidth),
    ascent: Math.fround(tm.ascent ?? fontMetrics.ascent),
    descent: Math.fround(tm.descent ?? fontMetrics.descent),
    strutAscent: Math.fround(tm.strutAscent ?? fontMetrics.strutAscent ?? tm.ascent),
    lineAscent: Math.fround(tm.lineAscent ?? fontMetrics.lineAscent ?? tm.ascent),
    lineBoxHeight: Math.fround(tm.lineBoxHeight ?? fontMetrics.lineBoxHeight ?? tm.normalLineHeight),
    ...(tm.normalLineHeight != null ? { normalLineHeight: tm.normalLineHeight } : {}),
    trimWidth: Math.fround(tm.trimWidth ?? resolvedWidth),
    text,
    textOffset: offset,
    advances: adv.slice(0, scalarCount),
    advanceOnly: Boolean(tm.advanceOnly),
    naturalLineHeight: Math.fround(tm.naturalLineHeight ?? tm.normalLineHeight ?? fontMetrics.normalLineHeight ?? fontMetrics.lineBoxHeight),
  };
}

export function buildTextBundle(input = {}, options = {}) {
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : (input.metricsRev !== undefined ? input.metricsRev : 0);
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;

  if (input.bundle && typeof input.bundle === 'object' && input.text === undefined && input.inline === undefined) {
    return normalizeTextBundle({ ...input.bundle, metricsRev: input.bundle.metricsRev !== undefined ? input.bundle.metricsRev : metricsRev });
  }

  const text = input.text !== undefined
    ? String(input.text)
    : (input.bundle && input.bundle.text !== undefined ? String(input.bundle.text) : '');
  const style = input.style || options.style || {};
  const provider = options.fontMetricsProvider || input.fontMetricsProvider;

  let measured = null;
  if (typeof provider === 'function') {
    measured = provider(text, {
      style,
      metricsRev,
      rootPx,
      node: options.node || null,
      slot: options.slot || null,
      ...(options.providerContext || {}),
    });
  } else if (provider && typeof provider.measure === 'function') {
    measured = provider.measure(text, { style, metricsRev, rootPx });
  }

  const est = estimateTextMetrics(text, style, metricsRev, rootPx);
  const fontMetrics = input.fontMetrics
    || (measured && measured.fontMetrics)
    || est.fontMetrics;

  if (!text) {
    const inline = input.inline != null
      ? input.inline
      : (measured && Array.isArray(measured.inline) ? measured.inline : null);
    const resolvedInline = inline ? inline.filter((e) => e && (e.kind === 'element' || e.type === 'element' || e.kind === 1)).map((e) => ({
      kind: 'element',
      nodeId: e.nodeId !== undefined ? e.nodeId : (e.id !== undefined ? e.id : options.resolveNodeId?.(e.path)),
    })).filter((e) => Number.isInteger(e.nodeId) && e.nodeId > 0) : null;
    return normalizeTextBundle({
      text: '',
      inline: resolvedInline && resolvedInline.length > 0 ? resolvedInline : null,
      textMetrics: null,
      fontMetrics,
      metricsRev,
    });
  }

  if (input.bundle && Array.isArray(input.bundle.inline)) {
    return normalizeTextBundle({ ...input.bundle, metricsRev: input.bundle.metricsRev !== undefined ? input.bundle.metricsRev : metricsRev });
  }

  const rawInline = Array.isArray(input.inline) ? input.inline
    : (measured && Array.isArray(measured.inline) ? measured.inline : null);
  const ownMetrics = input.textMetrics
    || (measured && (measured.textMetrics || measured.metrics))
    || null;

  if (rawInline && rawInline.some((e) => e && (e.kind === 'element' || e.type === 'element' || e.kind === 1))) {
    const normalizedInline = [];
    let textCursor = 0;
    for (const entry of rawInline) {
      if (entry && (entry.kind === 'element' || entry.type === 'element' || entry.kind === 1)) {
        const nodeId = entry.nodeId !== undefined ? entry.nodeId : (entry.id !== undefined ? entry.id : (typeof options.resolveNodeId === 'function' ? options.resolveNodeId(entry.path) : undefined));
        if (Number.isInteger(nodeId) && nodeId > 0) normalizedInline.push({ kind: 'element', nodeId });
      } else if (entry && typeof entry === 'object' && entry.text !== undefined) {
        const entryText = String(entry.text);
        normalizedInline.push(textEntryFromMetrics(
          entryText,
          entry.textOffset !== undefined ? entry.textOffset : textCursor,
          entry.width,
          entry.advances,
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
    const textMetrics = ownMetrics || {
      width: Math.fround(normalizedInline.reduce((acc, e) => acc + (e.kind === 'text' ? e.width : 0), 0)),
      ascent: fontMetrics.ascent,
      descent: fontMetrics.descent,
      normalLineHeight: fontMetrics.normalLineHeight,
      xHeight: est.textMetrics.xHeight,
      strutAscent: fontMetrics.strutAscent,
      lineAscent: fontMetrics.lineAscent,
      lineBoxHeight: fontMetrics.lineBoxHeight,
    };
    return normalizeTextBundle({ text, inline: normalizedInline, textMetrics, fontMetrics, metricsRev });
  }

  let width = ownMetrics && typeof ownMetrics.width === 'number' ? ownMetrics.width : undefined;
  let advances = measured && (measured.advances || measured.pen?.advances);
  if (width === undefined && advances) {
    width = Array.from(advances).reduce((a, b) => a + Number(b || 0), 0);
  }
  const tm = ownMetrics || est.textMetrics;
  if (width === undefined) width = est.width;
  const inline = [textEntryFromMetrics(text, 0, width, advances || est.advances, tm, fontMetrics)];
  const textMetrics = {
    width: Math.fround(width),
    ascent: Math.fround(tm.ascent ?? fontMetrics.ascent),
    descent: Math.fround(tm.descent ?? fontMetrics.descent),
    normalLineHeight: tm.normalLineHeight ?? fontMetrics.normalLineHeight,
    xHeight: Math.fround(tm.xHeight ?? est.textMetrics.xHeight),
    strutAscent: Math.fround(tm.strutAscent ?? fontMetrics.strutAscent),
    lineAscent: Math.fround(tm.lineAscent ?? fontMetrics.lineAscent),
    lineBoxHeight: Math.fround(tm.lineBoxHeight ?? fontMetrics.lineBoxHeight),
  };
  return normalizeTextBundle({ text, inline, textMetrics, fontMetrics, metricsRev });
}
