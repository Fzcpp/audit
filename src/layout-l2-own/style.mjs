import { STYLE_FIELD_KEYS, normalizeStyle, normalizeTextBundle, Lk2EncodeError } from '../lk2/frame.mjs';

const STYLE_KEY_SET = new Set(STYLE_FIELD_KEYS);

const LAYOUT_SHORTHAND_KEYS = new Set([
  'padding', 'paddingBlock', 'paddingInline',
  'margin', 'marginBlock', 'marginInline',
  'flex', 'flexFlow',
  'borderWidth', 'border', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
  'borderBlock', 'borderInline',
  'borderBlockStart', 'borderBlockEnd', 'borderInlineStart', 'borderInlineEnd',
  'inset', 'insetBlock', 'insetInline',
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
  'fontWeight', 'gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd',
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
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  } catch {
    return false;
  }
}

function safeErrorText(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '[unprintable]';
  }
}

function failStyle(code, message, path) {
  throw new Lk2EncodeError(message, code, path);
}

function guardedStyleRead(source, key, label) {
  try {
    return source[key];
  } catch (error) {
    if (error instanceof Lk2EncodeError) throw error;
    failStyle('INVALID_TYPE', `${label}: value could not be read for key '${safeErrorText(key)}': ${safeErrorText(error?.message ?? error)}`);
  }
}

function assertRootPxNumber(rootPx, label, path) {
  if (typeof rootPx !== 'number') {
    failStyle('INVALID_TYPE', `${label}: expected number, got ${typeof rootPx}`, path);
  }
  if (!Number.isFinite(rootPx) || rootPx <= 0) {
    failStyle('OUT_OF_RANGE', `${label}: expected positive finite number, got ${String(rootPx)}`, path);
  }
  return rootPx;
}

function resolveRootPx(options, fallback = 16) {
  if (options === null || options === undefined) return fallback;
  if (typeof options !== 'object' || Array.isArray(options) || !isPlainObject(options)) {
    failStyle('INVALID_TYPE', `style options: expected plain object, got ${styleValueTypeName(options)}`, 'options');
  }
  let rootPx;
  try {
    rootPx = options.rootPx;
  } catch (error) {
    if (error instanceof Lk2EncodeError) throw error;
    failStyle('INVALID_TYPE', `style options: rootPx could not be read: ${safeErrorText(error?.message ?? error)}`, 'options.rootPx');
  }
  if (rootPx === undefined || rootPx === null) return fallback;
  return assertRootPxNumber(rootPx, 'style options.rootPx', 'options.rootPx');
}

function resolveRootPxValue(rootPx) {
  if (rootPx === undefined || rootPx === null) return 16;
  return assertRootPxNumber(rootPx, 'rootPx', 'rootPx');
}

function styleValueTypeName(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function kebabToCamel(name) {
  return String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

export function normalizeCssPropName(name) {
  if (typeof name !== 'string' || name.length === 0) return typeof name === 'string' ? '' : '';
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

/**
 * Format one style value.
 *
 * Numeric values gain a `px` suffix only for length-like keys (LENGTH_KEYS
 * and other known STYLE_FIELD_KEYS); unitless keys (UNITLESS_NUMBER_KEYS,
 * lineHeight below 4, fontWeight/grid lines) and unknown keys stay bare.
 * Unknown keys are dropped by normalizeStyle anyway, so bare digits match
 * the public contract: callers must not expect `px` for keys the kernel
 * does not know. Relative `rem` strings resolve through the optional rootPx.
 */
export function formatStyleValue(key, value, rootPx = 16) {
  if (value === null) return null;
  if (value === undefined || value === '') return undefined;
  const effectiveRootPx = resolveRootPxValue(rootPx);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const numeric = Object.is(value, -0) ? 0 : value;
    if (key === 'lineHeight') return numeric >= 4 ? `${numeric}px` : String(numeric);
    if (UNITLESS_NUMBER_KEYS.has(key)) return String(numeric);
    if (LENGTH_KEYS.has(key)) return `${numeric}px`;
    if (STYLE_KEY_SET.has(key)) return `${numeric}px`;
    return String(numeric);
  }
  if (typeof value !== 'string') {
    failStyle('INVALID_STYLE_VALUE', `style.${safeErrorText(key)}: unsupported style value type ${styleValueTypeName(value)}`);
  }
  const text = value.trim();
  if (text === '') return undefined;
  const lower = text.toLowerCase();
  if (lower.endsWith('rem')) {
    const n = Number(lower.slice(0, -3));
    if (Number.isFinite(n)) return `${n * effectiveRootPx}px`;
  }
  return text;
}

function formatBasisValue(token, rootPx) {
  const s = String(token).trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) failStyle('INVALID_STYLE_VALUE', `style.flexBasis: non-finite number ${s}`);
    return n === 0 ? '0%' : `${n}px`;
  }
  return formatStyleValue('flexBasis', s, rootPx);
}

const FLEX_KEYWORDS = new Set(['none', 'auto', 'initial']);

function isFiniteNumberToken(token) {
  const s = String(token).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return false;
  return Number.isFinite(Number(s));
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
  if (parts.length === 1 && kw === 'initial') {
    expanded.flexGrow = '0';
    expanded.flexShrink = '1';
    expanded.flexBasis = 'auto';
    return;
  }
  const isNumToken = isFiniteNumberToken;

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

  if (!isNumToken(parts[0]) || !Number.isFinite(Number(parts[0]))) {
    failStyle('INVALID_STYLE_VALUE', `style.flex: invalid flex-grow token '${parts[0]}' (expected a finite number)`);
  }
  expanded.flexGrow = String(Number(parts[0]) === 0 ? 0 : Number(parts[0]));
  if (isNumToken(parts[1])) {
    expanded.flexShrink = String(Number(parts[1]) === 0 ? 0 : Number(parts[1]));
    expanded.flexBasis = parts.length >= 3 ? formatBasisValue(parts[2], rootPx) : '0%';
  } else if (parts.length === 2 && (parts[1].toLowerCase() === 'auto' || !FLEX_KEYWORDS.has(parts[1].toLowerCase()))) {
    expanded.flexShrink = '1';
    expanded.flexBasis = formatBasisValue(parts[1], rootPx);
  } else {
    failStyle('INVALID_STYLE_VALUE', `style.flex: invalid flex-shrink/basis token '${parts[1]}'`);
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
  const parts = typeof rawVal === 'number' ? [rawVal] : splitCssTokens(rawVal);
  const widthKw = new Set(['thin', 'medium', 'thick']);
  const styleKw = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
  for (const p of parts) {
    if (typeof p !== 'string') {
      expanded[`${prefix}Width`] = formatStyleValue(`${prefix}Width`, p, rootPx);
      break;
    }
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

function shorthandTokens(rawValue) {
  if (typeof rawValue === 'number') return [rawValue];
  return splitCssTokens(rawValue);
}

function expandBoxShorthand(prefix, suffix, rawValue, rootPx, target) {
  const parts = shorthandTokens(rawValue);
  if (parts.length === 0) return;
  const [top, right = top, bottom = top, left = right] = parts;
  target[`${prefix}Top${suffix}`] = formatStyleValue(`${prefix}Top${suffix}`, top, rootPx);
  target[`${prefix}Right${suffix}`] = formatStyleValue(`${prefix}Right${suffix}`, right, rootPx);
  target[`${prefix}Bottom${suffix}`] = formatStyleValue(`${prefix}Bottom${suffix}`, bottom, rootPx);
  target[`${prefix}Left${suffix}`] = formatStyleValue(`${prefix}Left${suffix}`, left, rootPx);
}

function expandPairShorthand(firstKey, secondKey, rawValue, rootPx, target) {
  const parts = shorthandTokens(rawValue);
  if (parts.length === 0) return;
  const first = parts[0] !== undefined ? parts[0] : 0;
  const second = parts[1] !== undefined ? parts[1] : first;
  target[firstKey] = formatStyleValue(firstKey, first, rootPx);
  target[secondKey] = formatStyleValue(secondKey, second, rootPx);
}

function setShorthandNulls(keys, expanded) {
  for (const key of keys) expanded[key] = null;
}

function assertShorthandValue(key, value) {
  if (value === null || value === undefined) return;
  if (typeof value === 'string' || typeof value === 'number') return;
  failStyle('INVALID_STYLE_VALUE', `style.${safeErrorText(key)}: unsupported shorthand value type ${styleValueTypeName(value)}`);
}

export function expandStyleShorthands(input, rootPx = 16) {
  const effectiveRootPx = resolveRootPxValue(rootPx);
  const expanded = {};
  if (!input || typeof input !== 'object') return expanded;
  let source = input;
  try {
    if (isPlainObject(input._values)) source = input._values;
  } catch {
    source = input;
  }
  let rawKeys;
  try {
    rawKeys = Object.keys(source);
  } catch (error) {
    failStyle('INVALID_TYPE', `style: expected readable object: ${safeErrorText(error?.message ?? error)}`);
  }
  for (const rawKey of rawKeys) {
    const rawVal = guardedStyleRead(source, rawKey, 'style');
    if (rawVal === undefined) continue;
    if (rawKey.startsWith('_') || rawKey === 'cssText' || rawKey === 'computed' || rawKey === 'style') continue;
    const key = normalizeCssPropName(rawKey);
    if (key.startsWith('--') || isPaintOnlyStyleProp(key)) continue;
    if (key === 'padding') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'], expanded);
      else expandBoxShorthand('padding', '', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'paddingBlock') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['paddingTop', 'paddingBottom'], expanded);
      else expandPairShorthand('paddingTop', 'paddingBottom', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'paddingInline') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['paddingLeft', 'paddingRight'], expanded);
      else expandPairShorthand('paddingLeft', 'paddingRight', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'margin') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['marginTop', 'marginRight', 'marginBottom', 'marginLeft'], expanded);
      else expandBoxShorthand('margin', '', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'marginBlock') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['marginTop', 'marginBottom'], expanded);
      else expandPairShorthand('marginTop', 'marginBottom', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'marginInline') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['marginLeft', 'marginRight'], expanded);
      else expandPairShorthand('marginLeft', 'marginRight', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'inset' || key === 'insetBlock' || key === 'insetInline') {
      assertShorthandValue(key, rawVal);
      if (key === 'insetBlock') {
        if (rawVal === null) setShorthandNulls(['top', 'bottom'], expanded);
        else expandPairShorthand('top', 'bottom', rawVal, effectiveRootPx, expanded);
      } else if (key === 'insetInline') {
        if (rawVal === null) setShorthandNulls(['left', 'right'], expanded);
        else expandPairShorthand('left', 'right', rawVal, effectiveRootPx, expanded);
      } else if (rawVal === null) {
        setShorthandNulls(['top', 'right', 'bottom', 'left'], expanded);
      } else {
        const parts = shorthandTokens(rawVal);
        const [top, right = top, bottom = top, left = right] = parts;
        expanded.top = formatStyleValue('top', top, effectiveRootPx);
        expanded.right = formatStyleValue('right', right, effectiveRootPx);
        expanded.bottom = formatStyleValue('bottom', bottom, effectiveRootPx);
        expanded.left = formatStyleValue('left', left, effectiveRootPx);
      }
      continue;
    }
    if (key === 'borderWidth') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'], expanded);
      else expandBoxShorthand('border', 'Width', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'border' || key === 'borderTop' || key === 'borderRight' || key === 'borderBottom' || key === 'borderLeft'
      || key === 'borderBlock' || key === 'borderInline' || key === 'borderBlockStart' || key === 'borderBlockEnd' || key === 'borderInlineStart' || key === 'borderInlineEnd') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) {
        if (key === 'border') setShorthandNulls(['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'], expanded);
        else if (key === 'borderBlock') setShorthandNulls(['borderTopWidth', 'borderBottomWidth'], expanded);
        else if (key === 'borderInline') setShorthandNulls(['borderLeftWidth', 'borderRightWidth'], expanded);
        else if (key === 'borderBlockStart') setShorthandNulls(['borderTopWidth'], expanded);
        else if (key === 'borderBlockEnd') setShorthandNulls(['borderBottomWidth'], expanded);
        else if (key === 'borderInlineStart') setShorthandNulls(['borderLeftWidth'], expanded);
        else if (key === 'borderInlineEnd') setShorthandNulls(['borderRightWidth'], expanded);
        else setShorthandNulls([`${key}Width`], expanded);
      } else if (key === 'border') {
        for (const side of ['borderTop', 'borderRight', 'borderBottom', 'borderLeft']) expandBorderSideShorthand(side, rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderBlock') {
        expandBorderSideShorthand('borderTop', rawVal, effectiveRootPx, expanded);
        expandBorderSideShorthand('borderBottom', rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderInline') {
        expandBorderSideShorthand('borderLeft', rawVal, effectiveRootPx, expanded);
        expandBorderSideShorthand('borderRight', rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderBlockStart') {
        expandBorderSideShorthand('borderTop', rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderBlockEnd') {
        expandBorderSideShorthand('borderBottom', rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderInlineStart') {
        expandBorderSideShorthand('borderLeft', rawVal, effectiveRootPx, expanded);
      } else if (key === 'borderInlineEnd') {
        expandBorderSideShorthand('borderRight', rawVal, effectiveRootPx, expanded);
      } else {
        expandBorderSideShorthand(key, rawVal, effectiveRootPx, expanded);
      }
      continue;
    }
    if (key === 'gap') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['rowGap', 'columnGap'], expanded);
      else expandPairShorthand('rowGap', 'columnGap', rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'flex') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['flexGrow', 'flexShrink', 'flexBasis'], expanded);
      else expandFlexShorthand(rawVal, effectiveRootPx, expanded);
      continue;
    }
    if (key === 'flexFlow') {
      assertShorthandValue(key, rawVal);
      if (rawVal === null) setShorthandNulls(['flexDirection', 'flexWrap'], expanded);
      else expandFlexFlowShorthand(rawVal, expanded);
      continue;
    }
    if (!STYLE_KEY_SET.has(key)) continue;
    const formatted = formatStyleValue(key, rawVal, effectiveRootPx);
    if (formatted === undefined) continue;
    expanded[key] = formatted;
  }
  return expanded;
}

export function normalizeOwnKernelStyle(input = {}, options = {}) {
  const rootPx = resolveRootPx(options);
  const effectiveInput = input === null || input === undefined ? {} : input;
  if (typeof effectiveInput !== 'object') return normalizeStyle({});
  if (!isPlainObject(effectiveInput)) return normalizeStyle({});
  const expanded = expandStyleShorthands(effectiveInput, rootPx);
  const out = {};
  for (const [key, value] of Object.entries(expanded)) {
    if (value === undefined) continue;
    out[key] = value === null ? null : String(value);
  }
  return normalizeStyle(out);
}

export function mergeOwnKernelStyle(baseStyle = {}, patchStyle = {}, options = {}) {
  const rootPx = resolveRootPx(options);
  const effectiveBase = baseStyle === null || baseStyle === undefined ? {} : baseStyle;
  const base = isPlainObject(effectiveBase) ? { ...effectiveBase } : {};
  const next = { ...base };
  const effectivePatch = patchStyle === null || patchStyle === undefined ? {} : patchStyle;
  const patch = typeof effectivePatch === 'object' && effectivePatch !== null ? effectivePatch : {};
  const groups = new Set();

  let patchKeys = [];
  if (patch && typeof patch === 'object') {
    try {
      patchKeys = Object.keys(patch);
    } catch (error) {
      failStyle('INVALID_TYPE', `style patch: expected readable object: ${safeErrorText(error?.message ?? error)}`);
    }
  }
  for (const rawKey of patchKeys) {
    const patchVal = guardedStyleRead(patch, rawKey, 'style patch');
    if (patchVal === undefined) continue;
    const key = normalizeCssPropName(rawKey);
    if (key === 'padding') groups.add('padding');
    else if (key === 'paddingBlock') groups.add('paddingBlock');
    else if (key === 'paddingInline') groups.add('paddingInline');
    else if (key === 'margin') groups.add('margin');
    else if (key === 'marginBlock') groups.add('marginBlock');
    else if (key === 'marginInline') groups.add('marginInline');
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
  if (groups.has('paddingBlock')) {
    delete next.paddingTop;
    delete next.paddingBottom;
  }
  if (groups.has('paddingInline')) {
    delete next.paddingLeft;
    delete next.paddingRight;
  }
  if (groups.has('margin')) {
    for (const k of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) delete next[k];
  }
  if (groups.has('marginBlock')) {
    delete next.marginTop;
    delete next.marginBottom;
  }
  if (groups.has('marginInline')) {
    delete next.marginLeft;
    delete next.marginRight;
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
  const effective = style === null || style === undefined ? {} : style;
  return JSON.stringify(normalizeStyle(effective));
}

export function textBundleContentKeyOf(bundle) {
  const effective = bundle === undefined ? null : bundle;
  try {
    const text = JSON.stringify(effective);
    return text === undefined ? 'null' : text;
  } catch (error) {
    if (error instanceof Lk2EncodeError) throw error;
    failStyle('INVALID_TYPE', `textBundle: content key could not be serialized: ${safeErrorText(error?.message ?? error)}`);
  }
}

export function normalizeExplicitTextBundle(bundle) {
  return normalizeTextBundle(bundle);
}
