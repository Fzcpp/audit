import { STYLE_FIELD_KEYS, normalizeStyle, normalizeTextBundle } from '../lk2/frame.mjs';

const STYLE_KEY_SET = new Set(STYLE_FIELD_KEYS);

const LAYOUT_SHORTHAND_KEYS = new Set([
  'padding', 'paddingBlock', 'paddingInline',
  'margin', 'marginBlock', 'marginInline',
  'flex', 'flexFlow',
  'borderWidth', 'border', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
  'inset',
]);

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

const PAINT_ONLY_PROPS = new Set([
  'opacity', 'visibility', 'zIndex', 'z-index',
  'color', 'background', 'backgroundColor', 'background-color',
  'borderColor', 'border-color', 'boxShadow', 'box-shadow',
  'borderRadius', 'border-radius',
  'transform', 'translate', 'rotate', 'scale', 'filter',
  'willChange', 'will-change', 'transition', 'animation', 'pointerEvents', 'pointer-events',
]);

export { PAINT_ONLY_PROPS };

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

export function isPaintOnlyStyleProp(prop) {
  const key = normalizeCssPropName(prop);
  return PAINT_ONLY_PROPS.has(key) || PAINT_ONLY_PROPS.has(prop);
}

export function isLayoutStyleProp(prop) {
  const key = normalizeCssPropName(prop);
  if (isPaintOnlyStyleProp(key)) return false;
  if (key.startsWith('--')) return false;
  return STYLE_KEY_SET.has(key) || LAYOUT_SHORTHAND_KEYS.has(key);
}

function splitCssTokens(value) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(value)) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function formatStyleValue(key, value, rootPx = 16) {
  if (value === null) return null;
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (key === 'lineHeight') return value >= 4 ? `${value}px` : String(value);
    if (key === 'aspectRatio' || key === 'opacity' || key === 'zIndex') return String(value);
    if (UNITLESS_NUMBER_KEYS.has(key)) return String(value);
    if (LENGTH_KEYS.has(key)) return `${value}px`;
    return `${value}px`;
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

function formatBasisValue(token, rootPx) {
  const s = String(token).trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return s === '0' ? '0%' : `${s}px`;
  return formatStyleValue('flexBasis', s, rootPx);
}

function expandFlexShorthand(rawVal, rootPx, expanded) {
  const parts = splitCssTokens(rawVal);
  if (parts.length === 0) return;
  const kw = parts[0].toLowerCase();
  if (parts.length === 1 && kw === 'none') {
    expanded.flexGrow = '0';
    expanded.flexShrink = '0';
    expanded.flexBasis = 'auto';
    return;
  }
  if (parts.length === 1 && kw === 'auto') {
    expanded.flexGrow = '1';
    expanded.flexShrink = '1';
    expanded.flexBasis = 'auto';
    return;
  }
  if (parts.length === 1 && (kw === 'initial' || kw === 'initial')) {
    expanded.flexGrow = '0';
    expanded.flexShrink = '1';
    expanded.flexBasis = 'auto';
    return;
  }
  const isNumToken = (t) => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(String(t).trim());

  if (parts.length === 1) {
    if (isNumToken(parts[0])) {
      expanded.flexGrow = formatStyleValue('flexGrow', Number(parts[0]), rootPx);
      expanded.flexShrink = '1';
      expanded.flexBasis = '0%';
    } else {
      expanded.flexGrow = '1';
      expanded.flexShrink = '1';
      expanded.flexBasis = formatBasisValue(parts[0], rootPx);
    }
    return;
  }

  const growVal = isNumToken(parts[0]) ? Number(parts[0]) : parts[0];
  expanded.flexGrow = isNumToken(parts[0]) ? String(growVal) : formatStyleValue('flexGrow', growVal, rootPx);
  if (isNumToken(parts[1])) {
    expanded.flexShrink = String(Number(parts[1]));
    expanded.flexBasis = parts.length >= 3 ? formatBasisValue(parts[2], rootPx) : '0%';
  } else {
    expanded.flexShrink = '1';
    expanded.flexBasis = parts.length >= 3 ? formatBasisValue(parts[2], rootPx) : formatBasisValue(parts[1], rootPx);
  }
}

function expandFlexFlowShorthand(rawVal, expanded) {
  const tokens = splitCssTokens(rawVal).map((t) => t.toLowerCase());
  for (const t of tokens) {
    if (t === 'row' || t === 'row-reverse' || t === 'column' || t === 'column-reverse') expanded.flexDirection = t;
    else if (t === 'nowrap' || t === 'wrap' || t === 'wrap-reverse') expanded.flexWrap = t;
  }
}

function expandBorderSideShorthand(sideKey, rawVal, rootPx, expanded) {
  const prefix = sideKey === 'border' ? 'border' : sideKey;
  const parts = splitCssTokens(rawVal);
  const widthKw = new Set(['thin', 'medium', 'thick']);
  const styleKw = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (styleKw.has(lower)) {
      if (lower === 'none' || lower === 'hidden') expanded[`${prefix}Width`] = '0px';
      continue;
    }
    if (widthKw.has(lower)) {
      expanded[`${prefix}Width`] = lower === 'thin' ? '1px' : (lower === 'medium' ? '3px' : '5px');
      continue;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%)?$/i.test(p) || typeof p === 'number') {
      expanded[`${prefix}Width`] = formatStyleValue(`${prefix}Width`, p, rootPx);
      break;
    }
  }
}

function expandBoxShorthand(prefix, suffix, rawValue, rootPx, target) {
  const parts = splitCssTokens(rawValue);
  if (parts.length === 0) return;
  const [top, right = top, bottom = top, left = right] = parts;
  target[`${prefix}Top${suffix}`] = formatStyleValue(`${prefix}Top${suffix}`, top, rootPx);
  target[`${prefix}Right${suffix}`] = formatStyleValue(`${prefix}Right${suffix}`, right, rootPx);
  target[`${prefix}Bottom${suffix}`] = formatStyleValue(`${prefix}Bottom${suffix}`, bottom, rootPx);
  target[`${prefix}Left${suffix}`] = formatStyleValue(`${prefix}Left${suffix}`, left, rootPx);
}

export function expandStyleShorthands(input, rootPx = 16) {
  const expanded = {};
  if (!input || typeof input !== 'object') return expanded;
  const source = isPlainObject(input._values) ? input._values : input;
  for (const rawKey of Object.keys(source)) {
    const rawVal = source[rawKey];
    if (rawVal === undefined) continue;
    if (rawKey.startsWith('_') || rawKey === 'cssText' || rawKey === 'computed' || rawKey === 'style') continue;
    const key = normalizeCssPropName(rawKey);
    if (key.startsWith('--') || isPaintOnlyStyleProp(key)) continue;
    if (key === 'padding' || key === 'paddingBlock') {
      expandBoxShorthand('padding', '', rawVal, rootPx, expanded);
      continue;
    }
    if (key === 'paddingInline') {
      const parts = splitCssTokens(rawVal);
      const left = parts[0] !== undefined ? parts[0] : 0;
      const right = parts[1] !== undefined ? parts[1] : left;
      expanded.paddingLeft = formatStyleValue('paddingLeft', left, rootPx);
      expanded.paddingRight = formatStyleValue('paddingRight', right, rootPx);
      continue;
    }
    if (key === 'margin') {
      expandBoxShorthand('margin', '', rawVal, rootPx, expanded);
      continue;
    }
    if (key === 'marginBlock') {
      expandBoxShorthand('margin', '', rawVal, rootPx, expanded);
      continue;
    }
    if (key === 'marginInline') {
      const parts = splitCssTokens(rawVal);
      const left = parts[0] !== undefined ? parts[0] : 0;
      const right = parts[1] !== undefined ? parts[1] : left;
      expanded.marginLeft = formatStyleValue('marginLeft', left, rootPx);
      expanded.marginRight = formatStyleValue('marginRight', right, rootPx);
      continue;
    }
    if (key === 'inset') {
      const parts = splitCssTokens(rawVal);
      const [top, right = top, bottom = top, left = right] = parts;
      expanded.top = formatStyleValue('top', top, rootPx);
      expanded.right = formatStyleValue('right', right, rootPx);
      expanded.bottom = formatStyleValue('bottom', bottom, rootPx);
      expanded.left = formatStyleValue('left', left, rootPx);
      continue;
    }
    if (key === 'borderWidth') {
      expandBoxShorthand('border', 'Width', rawVal, rootPx, expanded);
      continue;
    }
    if (key === 'border' || key === 'borderTop' || key === 'borderRight' || key === 'borderBottom' || key === 'borderLeft') {
      if (key === 'border') {
        for (const side of ['borderTop', 'borderRight', 'borderBottom', 'borderLeft']) expandBorderSideShorthand(side, rawVal, rootPx, expanded);
      } else {
        expandBorderSideShorthand(key, rawVal, rootPx, expanded);
      }
      continue;
    }
    if (key === 'gap') {
      const parts = splitCssTokens(rawVal);
      const row = parts[0] !== undefined ? parts[0] : 0;
      const col = parts[1] !== undefined ? parts[1] : row;
      expanded.rowGap = formatStyleValue('rowGap', row, rootPx);
      expanded.columnGap = formatStyleValue('columnGap', col, rootPx);
      continue;
    }
    if (key === 'flex') {
      expandFlexShorthand(rawVal, rootPx, expanded);
      continue;
    }
    if (key === 'flexFlow') {
      expandFlexFlowShorthand(rawVal, expanded);
      continue;
    }
    if (!STYLE_KEY_SET.has(key)) continue;
    const formatted = formatStyleValue(key, rawVal, rootPx);
    if (formatted === undefined) continue;
    expanded[key] = formatted;
  }
  return expanded;
}

export function normalizeOwnKernelStyle(input = {}, options = {}) {
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;
  if (!input || typeof input !== 'object') return normalizeStyle({});
  const expanded = expandStyleShorthands(input, rootPx);
  const out = {};
  for (const [key, value] of Object.entries(expanded)) {
    if (value === undefined) continue;
    out[key] = value === null ? null : String(value);
  }
  return normalizeStyle(out);
}

export function mergeOwnKernelStyle(baseStyle = {}, patchStyle = {}, options = {}) {
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;
  const base = isPlainObject(baseStyle) ? { ...baseStyle } : {};
  const next = { ...base };
  const patch = patchStyle && typeof patchStyle === 'object' ? patchStyle : {};
  const groups = new Set();

  for (const rawKey of Object.keys(patch)) {
    if (patch[rawKey] === undefined) continue;
    const key = normalizeCssPropName(rawKey);
    if (key === 'padding' || key === 'paddingBlock' || key === 'paddingInline') groups.add('padding');
    else if (key === 'margin' || key === 'marginBlock' || key === 'marginInline') groups.add('margin');
    else if (key === 'borderWidth') groups.add('borderWidth');
    else if (key === 'border') groups.add('borderAll');
    else if (key === 'gap') groups.add('gap');
    else if (key === 'flex') groups.add('flex');
    else if (key === 'flexFlow') groups.add('flexFlow');
    if (isPaintOnlyStyleProp(key) || key.startsWith('--')) delete next[key];
  }

  if (groups.has('padding')) {
    for (const k of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) delete next[k];
  }
  if (groups.has('margin')) {
    for (const k of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) delete next[k];
  }
  if (groups.has('borderWidth')) {
    for (const k of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) delete next[k];
  }
  if (groups.has('borderAll')) {
    for (const k of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) delete next[k];
  }
  if (groups.has('gap')) {
    delete next.rowGap;
    delete next.columnGap;
    delete next.gap;
  }
  if (groups.has('flex')) {
    delete next.flexGrow;
    delete next.flexShrink;
    delete next.flexBasis;
  }
  if (groups.has('flexFlow')) {
    delete next.flexDirection;
    delete next.flexWrap;
  }

  const patchExpanded = expandStyleShorthands(patch, rootPx);
  for (const [key, value] of Object.entries(patchExpanded)) {
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  return normalizeOwnKernelStyle(next, { rootPx });
}

export function styleContentKeyOf(style) {
  return JSON.stringify(normalizeStyle(style || {}));
}

export function textBundleContentKeyOf(bundle) {
  return JSON.stringify(bundle || null);
}

export function normalizeExplicitTextBundle(bundle) {
  return normalizeTextBundle(bundle);
}
