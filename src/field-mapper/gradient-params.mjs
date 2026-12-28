// CSS linear/radial-gradient parsing and parameter-row packing.
// Encoding is bit-compatible with prototypes/batch/param-table.mjs (128 f32 per row):
// linear (rowKind 0x01): stops at slots 13..52 as [r,g,b,a,posPx] in pixels along the gradient line.
// radial (rowKind 0x02, docs/03 §3.4): slots 6..7=center (normalized [0..1] fractions),
// 8..9=radii (CSS px), 10=originOffsetY slot reused (0), 11=repeat (normalized last-stop
// fraction for repeating-*, else 0), 12=stopCount, stops at 13.. as [r,g,b,a,pos] where
// pos is the normalized elliptical distance t (0..1; percent stops exact, px/calc stops
// pre-divided by rx — exact for circles, approximate on y-extremes for ellipses since a
// px ray length maps to t direction-dependently; consumers must read pos as t).
// Consumer status (M1255 R1): the batch prototype shaders still read 0x02 rows as linear
// (slots 6..7 dir, 8 len, stops in px) and the prototype decodeGradientRow throws on
// 0x02. decodeGradientRow here (re-export below) dispatches 0x02 to the radial decoder;
// style-to-slots gates radial emission behind ctx.gradientConsumerSupportsRadial.

import {
  PARAM_ROW_FLOATS,
  PARAM_TEXELS_PER_ROW,
  PARAM_ROW_KIND,
  GRADIENT_SLOTS,
  MAX_GRADIENT_STOPS,
  buildGradientSpec,
  encodeGradientRow,
  decodeGradientRow as decodeLinearGradientRow,
} from '../../prototypes/batch/param-table.mjs';
import {
  NAMED_COLORS,
  normalizeNewlines,
  extractFunctionCall,
  splitTopLevel,
  splitTopLevelWords,
  parseColor,
  toFiniteNumber,
  resolveCssVars,
  evaluateCalc,
  missingCalcBase,
} from './values.mjs';

export {
  PARAM_ROW_FLOATS,
  PARAM_TEXELS_PER_ROW,
  PARAM_ROW_KIND,
  GRADIENT_SLOTS,
  MAX_GRADIENT_STOPS,
  buildGradientSpec,
  encodeGradientRow,
};

const ANGLE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|turn|rad|grad)$/i;
const SIDES = new Set(['top', 'right', 'bottom', 'left']);

export function normalizeAngleDeg(deg) {
  const finite = toFiniteNumber(deg, 'gradient angle');
  const normalized = ((finite % 360) + 360) % 360;
  return normalized === 0 ? 0 : normalized;
}

function angleDegToDir(angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  const sx = Math.sin(rad);
  const cy = -Math.cos(rad);
  return [Math.abs(sx) < 1e-12 ? 0 : sx, Math.abs(cy) < 1e-12 ? 0 : cy];
}

export function gradientLineLengthFor(boxW, boxH, dir) {
  const width = toFiniteNumber(boxW, 'gradientLineLengthFor boxW');
  const height = toFiniteNumber(boxH, 'gradientLineLengthFor boxH');
  if (!dir || typeof dir.length !== 'number' || dir.length < 2) {
    throw new TypeError('gradientLineLengthFor: dir must be a [dx, dy] array');
  }
  const dx = toFiniteNumber(dir[0], 'gradientLineLengthFor dir[0]');
  const dy = toFiniteNumber(dir[1], 'gradientLineLengthFor dir[1]');
  const len = Math.abs(width * dx) + Math.abs(height * dy);
  if (!Number.isFinite(len)) {
    throw new RangeError(`gradientLineLengthFor: gradient line length overflows finite range (boxW=${width}, boxH=${height}, dir=[${dx}, ${dy}])`);
  }
  return len;
}

function validatedMaxStops(value, label) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: maxStops must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function parseDirectionPhrase(text) {
  const compact = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!compact.startsWith('to ')) return null;
  const words = compact.slice(3).trim().split(' ');
  if (words.length === 1 && SIDES.has(words[0])) {
    const side = words[0];
    const angleDeg = side === 'top' ? 0 : side === 'right' ? 90 : side === 'bottom' ? 180 : 270;
    return {
      direction: `to ${side}`,
      angleDeg,
      isCorner: false,
      vector: side === 'left' ? [-1, 0] : side === 'right' ? [1, 0] : side === 'bottom' ? [0, 1] : [0, -1],
    };
  }
  if (words.length === 2) {
    const [w0, w1] = words;
    const vertical = SIDES.has(w0) && (w0 === 'top' || w0 === 'bottom') ? w0 : (w1 === 'top' || w1 === 'bottom') ? w1 : null;
    const horizontal = SIDES.has(w0) && (w0 === 'left' || w0 === 'right') ? w0 : (w1 === 'left' || w1 === 'right') ? w1 : null;
    if (vertical && horizontal && words.length === 2) {
      const dx = horizontal === 'left' ? -1 : 1;
      const dy = vertical === 'top' ? -1 : 1;
      const canonical = `to ${vertical} ${horizontal}`;
      const angleDeg = normalizeAngleDeg((Math.atan2(dx, -dy) * 180) / Math.PI);
      return {
        direction: canonical,
        angleDeg,
        isCorner: true,
        vector: [dx, dy],
      };
    }
  }
  throw new RangeError(`linear-gradient: invalid direction keyword '${text}'`);
}

function extractLeadingColorToken(part, label) {
  const text = part.trim();
  if (!text) throw new RangeError(`${label}: empty gradient stop`);
  const fnMatch = /^([a-zA-Z][\w-]*)\s*\(/.exec(text);
  if (fnMatch) {
    const openIdx = text.indexOf('(', 0);
    let depth = 0;
    for (let i = openIdx; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          const colorToken = text.slice(0, i + 1);
          return { colorToken, rest: text.slice(i + 1).trim() };
        }
      }
    }
    throw new RangeError(`${label}: unclosed color function in stop ${JSON.stringify(part)}`);
  }
  const ws = text.search(/\s/);
  if (ws === -1) return { colorToken: text, rest: '' };
  return { colorToken: text.slice(0, ws), rest: text.slice(ws).trim() };
}

const STOP_NUM_SRC = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?';
const STOP_PERCENT_RE = new RegExp(`^(${STOP_NUM_SRC})%$`, 'i');
const STOP_PX_RE = new RegExp(`^(${STOP_NUM_SRC})px$`, 'i');
const STOP_LENGTH_RE = new RegExp(`^(${STOP_NUM_SRC})([a-z%]*)$`, 'i');
const MATH_FN_RE = /^(?:calc|clamp|min|max)\(/i;

function parseStopPositionToken(token, label) {
  const t = token.trim();
  if (t === '0') return { posKind: 'percent', posPercent: 0, posPxValue: null, posRaw: token };
  const pct = STOP_PERCENT_RE.exec(t);
  if (pct) {
    const value = toFiniteNumber(pct[1], `${label} stop position`) / 100;
    return { posKind: 'percent', posPercent: value, posPxValue: null, posRaw: token };
  }
  const px = STOP_PX_RE.exec(t);
  if (px) {
    const value = toFiniteNumber(px[1], `${label} stop position`);
    return { posKind: 'px', posPercent: null, posPxValue: value, posRaw: token };
  }
  // Deferred positions (M802): var()/calc()/clamp()/min()/max() tokens and
  // non-px lengths (em/rem/vw/vh) cannot be resolved at parse time without
  // a box/font/viewport context, and packLinearGradientRow parses before
  // the box is known. They are kept symbolic ({ posKind: 'calc' }) and
  // resolved in buildGradientSpecFromParsed against the gradient-line
  // length. Bare non-math lengths other than %/px keep the historical
  // rejection at parse time.
  if (/var\(/i.test(t) || MATH_FN_RE.test(t)) {
    return { posKind: 'calc', posPercent: null, posPxValue: null, posRaw: token };
  }
  throw new RangeError(`${label}: unsupported stop position '${token}' (expected % or px)`);
}

// Resolve one deferred ('calc') stop position to pixels along the gradient
// line. `len` is the gradient-line length: percentages (including bare
// `N%`/`Npx` results of var()/calc() resolution) resolve against it, while
// em/rem/vw/vh terms use the caller's ctx bases. A term whose base was not
// supplied throws, aligned with the var()-bare path below and with
// parseLengthPx (M802 round 2, rev-m802-r1 p2-2); evaluateCalc no longer
// invents 16px fonts or a 0 viewport. A calc() that yields a bare number
// (e.g. calc(30)) is not a valid stop position and throws.
function resolveCalcStopPx(entry, len, ctx, label) {
  let tok = String(entry.posRaw || '').trim();
  const context = ctx || {};
  const hasVar = /var\(/i.test(tok);
  if (hasVar || typeof context.resolveCalc === 'function') {
    if (hasVar) tok = resolveCssVars(tok, context, label).trim();
    if (typeof context.resolveCalc === 'function' && MATH_FN_RE.test(tok)) {
      const resolved = context.resolveCalc(tok);
      if (typeof resolved === 'string') tok = resolved.trim();
      else if (typeof resolved === 'number' && Number.isFinite(resolved)) return resolved;
    }
  }
  if (tok === '0') return 0;
  const pct = STOP_PERCENT_RE.exec(tok);
  if (pct) return (toFiniteNumber(pct[1], `${label} stop position`) / 100) * len;
  const pxm = STOP_PX_RE.exec(tok);
  if (pxm) return toFiniteNumber(pxm[1], `${label} stop position`);
  if (MATH_FN_RE.test(tok)) {
    const calcCtx = { ...context, percentBase: len, percentBasePx: len };
    const missing = missingCalcBase(tok, calcCtx);
    if (missing) {
      throw new RangeError(`${label}: stop position '${entry.posRaw}' ${missing.unit} term requires ctx.${missing.ctxName}`);
    }
    const res = evaluateCalc(tok, calcCtx);
    if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value;
    throw new RangeError(`${label}: unsupported calc stop position '${entry.posRaw}' (expected a length or percentage along the gradient line)`);
  }
  const lenMatch = STOP_LENGTH_RE.exec(tok);
  if (lenMatch) {
    const num = toFiniteNumber(lenMatch[1], `${label} stop position`);
    const unit = lenMatch[2].toLowerCase();
    if (unit === 'em') {
      const fs = typeof context.fontSizePx === 'number' && Number.isFinite(context.fontSizePx)
        ? context.fontSizePx
        : (typeof context.parentFontSize === 'number' && Number.isFinite(context.parentFontSize) ? context.parentFontSize : null);
      if (fs === null) throw new RangeError(`${label}: stop position '${entry.posRaw}' requires ctx.fontSizePx`);
      return num * fs;
    }
    if (unit === 'rem') {
      const rs = typeof context.rootPx === 'number' && Number.isFinite(context.rootPx)
        ? context.rootPx
        : (typeof context.rootFontSize === 'number' && Number.isFinite(context.rootFontSize) ? context.rootFontSize : null);
      if (rs === null) throw new RangeError(`${label}: stop position '${entry.posRaw}' requires ctx.rootPx`);
      return num * rs;
    }
    if (unit === 'vw' || unit === 'vh') {
      const vp = context.viewport && typeof context.viewport === 'object' ? context.viewport : {};
      const base = unit === 'vw'
        ? (context.viewportWidthPx ?? context.viewportWidth ?? vp.width)
        : (context.viewportHeightPx ?? context.viewportHeight ?? vp.height);
      if (typeof base !== 'number' || !Number.isFinite(base)) {
        throw new RangeError(`${label}: stop position '${entry.posRaw}' requires a viewport base in ctx`);
      }
      return (num / 100) * base;
    }
  }
  throw new RangeError(`${label}: unsupported stop position '${entry.posRaw}' (expected % or px)`);
}

function resolveNormalizedPositions(entries, lenForPx = 1) {
  const n = entries.length;
  const pos = entries.map((e) => {
    if (e.posKind === 'percent') return e.posPercent;
    if (e.posKind === 'px') return (e.posPxValue / lenForPx);
    return null;
  });
  if (pos[0] === null) pos[0] = 0;
  if (pos[n - 1] === null) pos[n - 1] = 1;
  for (let i = 1; i < n - 1; i += 1) {
    if (pos[i] !== null) continue;
    let next = i;
    while (next < n && pos[next] === null) next += 1;
    const before = pos[i - 1];
    const after = next < n ? pos[next] : 1;
    for (let fill = i; fill < next; fill += 1) {
      pos[fill] = before + ((after - before) * (fill - i + 1)) / (next - i + 1);
    }
    i = next - 1;
  }
  for (let i = 1; i < n; i += 1) {
    if (pos[i] < pos[i - 1]) pos[i] = pos[i - 1];
  }
  return pos;
}

function resolvePixelPositions(entries, normalizedPositions, len) {
  const hasPx = entries.some((e) => e.posKind === 'px');
  if (!hasPx) {
    return normalizedPositions.map((p) => p * len);
  }
  const rawPx = entries.map((e) => {
    if (e.posKind === 'px') return e.posPxValue;
    if (e.posKind === 'percent') return e.posPercent * len;
    return null;
  });
  const n = rawPx.length;
  if (rawPx[0] === null) rawPx[0] = 0;
  if (rawPx[n - 1] === null) rawPx[n - 1] = len;
  for (let i = 1; i < n - 1; i += 1) {
    if (rawPx[i] !== null) continue;
    let next = i;
    while (next < n && rawPx[next] === null) next += 1;
    const before = rawPx[i - 1];
    const after = next < n ? rawPx[next] : len;
    for (let fill = i; fill < next; fill += 1) {
      rawPx[fill] = before + ((after - before) * (fill - i + 1)) / (next - i + 1);
    }
    i = next - 1;
  }
  for (let i = 1; i < n; i += 1) {
    if (rawPx[i] < rawPx[i - 1]) rawPx[i] = rawPx[i - 1];
  }
  return rawPx;
}

export function parseLinearGradient(css, ctx) {
  if (typeof css !== 'string') throw new TypeError(`parseLinearGradient: expected CSS string, got ${typeof css}`);
  const label = (ctx && ctx.label) || 'linear-gradient';
  const fn = extractFunctionCall(normalizeNewlines(css).trim());
  if (!fn) throw new RangeError(`${label}: expected a complete linear-gradient(...) function, got ${JSON.stringify(css)}`);
  if (fn.name !== 'linear-gradient' && fn.name !== 'repeating-linear-gradient') {
    throw new RangeError(`${label}: unsupported gradient function '${fn.name}(...)' (only linear-gradient supported)`);
  }
  const repeating = fn.name === 'repeating-linear-gradient';
  const rawParts = splitTopLevel(fn.args, ',');
  if (rawParts.length < 2 || rawParts.some((p) => p === '')) {
    throw new RangeError(`${label}: linear-gradient requires at least 2 non-empty color stops`);
  }

  let angleDeg = 180;
  let direction = null;
  let isCorner = false;
  let cornerVector = null;
  let stopParts = rawParts;
  const first = rawParts[0];
  const directionInfo = parseDirectionPhrase(first);
  if (directionInfo) {
    angleDeg = directionInfo.angleDeg;
    direction = directionInfo.direction;
    isCorner = directionInfo.isCorner;
    cornerVector = directionInfo.vector;
    stopParts = rawParts.slice(1);
  } else {
    const angleMatch = ANGLE_RE.exec(first.trim());
    if (angleMatch) {
      const num = toFiniteNumber(angleMatch[1], `${label} angle`);
      const unit = angleMatch[2].toLowerCase();
      const deg = unit === 'deg' ? num
        : unit === 'turn' ? num * 360
          : unit === 'rad' ? (num * 180) / Math.PI
            : num * 0.9;
      angleDeg = normalizeAngleDeg(deg);
      stopParts = rawParts.slice(1);
    }
  }

  const maxStops = validatedMaxStops(ctx ? ctx.maxStops : undefined, label);
  if (stopParts.length < 2) {
    throw new RangeError(`${label}: expected at least 2 color stops, got ${stopParts.length}`);
  }
  if (maxStops !== null && stopParts.length > maxStops) {
    throw new RangeError(`${label}: stop count ${stopParts.length} exceeds maxStops ${maxStops}`);
  }

  const entries = [];
  stopParts.forEach((part, stopIndex) => {
    const { colorToken, rest } = extractLeadingColorToken(part, `${label}.stops[${stopIndex}]`);
    const positionTokens = rest ? splitTopLevelWords(rest) : [];
    if (positionTokens.length > 2) {
      throw new RangeError(`${label}.stops[${stopIndex}]: at most 2 positions allowed, got ${positionTokens.length}`);
    }
    const isCurrent = colorToken.trim().toLowerCase() === 'currentcolor';
    let color = null;
    let needsCurrentColor = false;
    if (isCurrent && (!ctx || ctx.currentColor === undefined || ctx.currentColor === null)) {
      needsCurrentColor = true;
    } else {
      color = parseColor(colorToken, { ...ctx, label: `${label}.stops[${stopIndex}].color` });
    }
    const positions = positionTokens.length
      ? positionTokens.map((tok) => parseStopPositionToken(tok, `${label}.stops[${stopIndex}]`))
      : [{ posKind: 'none', posPercent: null, posPxValue: null, posRaw: null }];
    for (const pos of positions) {
      entries.push({ color: color ? color.slice() : null, colorRaw: colorToken, needsCurrentColor, ...pos });
    }
  });

  if (entries.length < 2) throw new RangeError(`${label}: expected at least 2 expanded stops`);
  if (maxStops !== null && entries.length > maxStops) {
    throw new RangeError(`${label}: expanded stop count ${entries.length} exceeds maxStops ${maxStops}`);
  }

  const hasPx = entries.some((e) => e.posKind === 'px' || e.posKind === 'calc');
  const normPositions = hasPx ? null : resolveNormalizedPositions(entries, 1);
  const stops = entries.map((entry, idx) => {
    const pos = normPositions ? normPositions[idx] : (entry.posKind === 'percent' ? entry.posPercent : (entry.posKind === 'px' && entry.posPxValue === 0 ? 0 : null));
    return Object.freeze({
      color: entry.color ? Object.freeze(entry.color.slice()) : null,
      colorRaw: entry.colorRaw,
      needsCurrentColor: entry.needsCurrentColor,
      pos,
      posNorm: pos,
      posPercent: entry.posPercent,
      posPx: entry.posPxValue,
      posKind: entry.posKind,
      posRaw: entry.posRaw !== undefined ? entry.posRaw : null,
    });
  });

  return Object.freeze({
    type: fn.name,
    repeating,
    angleDeg,
    angle: angleDeg,
    angleRad: (angleDeg * Math.PI) / 180,
    direction,
    isCorner,
    cornerVector: cornerVector ? Object.freeze(cornerVector.slice()) : null,
    stops: Object.freeze(stops),
    stopCount: stops.length,
    _entries: Object.freeze(entries.map((entry) => Object.freeze({
      ...entry,
      color: entry.color ? Object.freeze(entry.color.slice()) : null,
    }))),
  });
}

function normalizeBoxInput(boxLike, label = 'gradient box') {
  if (boxLike === undefined || boxLike === null) return { box: [1, 1], explicit: false };
  let w;
  let h;
  if (Array.isArray(boxLike) || ArrayBuffer.isView(boxLike)) {
    if (boxLike.length !== 2) throw new TypeError(`${label}: box array must be [width, height]`);
    w = boxLike[0];
    h = boxLike[1];
  } else if (typeof boxLike === 'object') {
    if (boxLike.box !== undefined) return normalizeBoxInput(boxLike.box, label);
    w = boxLike.boxW !== undefined ? boxLike.boxW : (boxLike.width !== undefined ? boxLike.width : boxLike.w);
    h = boxLike.boxH !== undefined ? boxLike.boxH : (boxLike.height !== undefined ? boxLike.height : boxLike.h);
  }
  if (w === undefined || h === undefined) return { box: [1, 1], explicit: false };
  const width = toFiniteNumber(w, `${label}[0]`);
  const height = toFiniteNumber(h, `${label}[1]`);
  if (width < 0 || height < 0) throw new RangeError(`${label}: box dimensions must be >= 0`);
  return { box: [width, height], explicit: true };
}

function buildGradientSpecFromParsed(parsed, prevColorResolver, options = {}) {
  let resolver = prevColorResolver;
  let opts = options || {};
  if (Array.isArray(resolver) || ArrayBuffer.isView(resolver)) {
    opts = typeof opts === 'object' && opts !== null && !Array.isArray(opts) ? { ...opts, box: opts.box || resolver } : { box: resolver };
    resolver = undefined;
  } else if (resolver && typeof resolver === 'object' && typeof resolver !== 'function') {
    const looksLikeCtx = resolver.box !== undefined || resolver.boxW !== undefined || resolver.width !== undefined
      || resolver.currentColor !== undefined || resolver.currentColorRaw !== undefined || resolver.resolveColor !== undefined
      || resolver.vars !== undefined || resolver.resolveVar !== undefined || resolver.resolveCalc !== undefined;
    if (looksLikeCtx) {
      opts = { ...resolver, ...opts };
    }
  }

  const ctx = opts.ctx || opts;
  const { box, explicit } = normalizeBoxInput(opts.box !== undefined ? opts.box : (opts.boxSize !== undefined ? opts.boxSize : opts.boxRect));
  let angleDeg = parsed.angleDeg;
  if (parsed.isCorner && explicit && parsed.cornerVector) {
    const vx = parsed.cornerVector[0] * box[0];
    const vy = parsed.cornerVector[1] * box[1];
    if (vx !== 0 || vy !== 0) {
      angleDeg = normalizeAngleDeg((Math.atan2(vx, -vy) * 180) / Math.PI);
    }
  }

  const dir = angleDegToDir(angleDeg);
  const len = gradientLineLengthFor(box[0], box[1], dir);
  if (!(len > 0)) throw new RangeError(`linear-gradient: gradient line length must be > 0 (box=[${box}], dir=[${dir}])`);

  let colorResolverFn = null;
  let currentColor = ctx.currentColor !== undefined ? ctx.currentColor : ctx.currentColorRaw;
  if (typeof resolver === 'function') {
    colorResolverFn = resolver;
  } else if (typeof resolver === 'string' || Array.isArray(resolver) || ArrayBuffer.isView(resolver)) {
    currentColor = resolver;
  } else if (resolver && typeof resolver === 'object') {
    if (typeof resolver.resolveColor === 'function') colorResolverFn = (token, info) => resolver.resolveColor(token, info);
    else if (typeof resolver.get === 'function') colorResolverFn = (token) => resolver.get(token);
    if (currentColor === undefined) currentColor = resolver.currentColor !== undefined ? resolver.currentColor : resolver.currentColorRaw;
  }

  if (colorResolverFn === null && typeof ctx.resolveColor === 'function' && ctx.resolveColor !== colorResolverFn) {
    colorResolverFn = ctx.resolveColor;
  }

  const colorCtx = {
    currentColor,
    vars: ctx.vars,
    resolveVar: ctx.resolveVar,
    resolveCalc: ctx.resolveCalc,
  };

  const rawEntries = parsed._entries || parsed.stops.map((s) => ({
    color: s.color,
    colorRaw: s.colorRaw,
    needsCurrentColor: s.needsCurrentColor,
    posKind: s.posKind !== undefined && s.posKind !== null
      ? s.posKind
      : (s.posPercent !== null ? 'percent' : (s.posPx !== null ? 'px' : 'none')),
    posPercent: s.posPercent,
    posPxValue: s.posPx,
    posRaw: s.posRaw !== undefined ? s.posRaw : null,
  }));
  const entries = rawEntries.map((entry) => ({
    ...entry,
    color: entry.color ? entry.color.slice() : null,
  }));

  const resolvedColors = entries.map((entry, index) => {
    if (entry.color && !entry.needsCurrentColor) return entry.color;
    const token = entry.colorRaw;
    if (colorResolverFn) {
      let custom;
      for (let depth = 0; depth < 4; depth += 1) {
        const out = colorResolverFn(token, {
          index,
          stop: Object.freeze({ ...entry, color: entry.color ? Object.freeze(entry.color.slice()) : null }),
          currentColor,
          gradient: parsed,
        });
        if (out === undefined || out === null) break;
        if ((typeof out === 'string' && out.trim().toLowerCase() === 'currentcolor')) {
          if (currentColor !== undefined && currentColor !== null) {
            return parseColor(String(out), { ...colorCtx, label: `gradient stop[${index}]` });
          }
          custom = out;
          continue;
        }
        if (typeof out === 'string') return parseColor(out, { ...colorCtx, label: `gradient stop[${index}]` });
        return parseColor(out, { label: `gradient stop[${index}]` });
      }
      if (custom !== undefined) {
        throw new Error(`gradient stop[${index}]: color resolver left '${token}' unresolved`);
      }
    }
    return parseColor(token, { ...colorCtx, label: `gradient stop[${index}]` });
  });

  // Deferred calc/var positions resolve here, where the gradient-line
  // length (and therefore the % base) is known. Resolved entries become
  // plain px stops; interpolation and clamping then follow the existing
  // pixel-position path exactly.
  const resolvedEntries = entries.map((entry, index) => {
    if (entry.posKind !== 'calc') return entry;
    const px = resolveCalcStopPx(entry, len, { ...ctx, ...colorCtx }, `gradient stop[${index}]`);
    return { ...entry, posKind: 'px', posPercent: null, posPxValue: px };
  });
  const hasPx = resolvedEntries.some((e) => e.posKind === 'px');
  const normPositions = hasPx ? resolveNormalizedPositions(resolvedEntries, len) : resolveNormalizedPositions(resolvedEntries, 1);
  const pixelPositions = resolvePixelPositions(resolvedEntries, normPositions, len);

  const requestedMaxStops = validatedMaxStops(opts.maxStops, 'linear-gradient');
  const maxStops = requestedMaxStops !== null ? requestedMaxStops : MAX_GRADIENT_STOPS;
  if (resolvedColors.length < 2 || resolvedColors.length > maxStops || maxStops > MAX_GRADIENT_STOPS) {
    throw new RangeError(`linear-gradient: encoded stop count must be 2..${MAX_GRADIENT_STOPS}, got ${resolvedColors.length}`);
  }

  const repeat = parsed.repeating ? Math.max(...pixelPositions) : 0;
  if (parsed.repeating && !(repeat > 0)) {
    throw new RangeError('repeating-linear-gradient: repeat span must be positive');
  }

  const originOffset = opts.originOffset ? [toFiniteNumber(opts.originOffset[0], 'originOffset[0]'), toFiniteNumber(opts.originOffset[1], 'originOffset[1]')] : [0, 0];

  return {
    box: [box[0], box[1]],
    angleDeg,
    dir,
    len,
    originOffset,
    repeat,
    kind: parsed.repeating ? 1 : 0,
    stops: resolvedColors.map((color, i) => ({ color: color.slice(), pos: pixelPositions[i] })),
  };
}

function gradientParseCtx(prevColorResolver, options) {
  // packLinearGradientRow / linearGradientSpec historically parsed with no
  // ctx, so var() color stops threw before the spec-build ctx (vars,
  // currentColor, resolveVar) could apply. Thread that ctx into the parse
  // step; a resolver object that does not look like a ctx contributes its
  // vars/resolveVar when present.
  const opts = options && typeof options === 'object' ? options : {};
  const optCtx = opts.ctx && typeof opts.ctx === 'object' ? opts.ctx : {};
  const resolverObj = prevColorResolver && typeof prevColorResolver === 'object' && !Array.isArray(prevColorResolver) && !ArrayBuffer.isView(prevColorResolver)
    ? prevColorResolver
    : null;
  const merged = { ...(resolverObj || {}), ...opts, ...optCtx };
  if (opts.ctx && typeof opts.ctx === 'object') merged.ctx = opts.ctx;
  return merged;
}

// ---- Radial gradients (M1255) ----

const RADIAL_SHAPES = new Set(['circle', 'ellipse']);
const RADIAL_EXTENTS = new Set(['closest-side', 'farthest-side', 'closest-corner', 'farthest-corner']);
const RADIAL_POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center']);
const RADIAL_SIZE_PCT_RE = new RegExp(`^(${STOP_NUM_SRC})%$`, 'i');
const RADIAL_SIZE_PX_RE = new RegExp(`^(${STOP_NUM_SRC})px$`, 'i');
// Leading tokens that are unambiguously a color stop, never a preamble:
// mirroring extractLeadingColorToken, a leading color function / hex /
// currentColor keyword short-circuits the preamble probe (probe-and-throw
// misclassified `currentColor 0%` as a preamble when no ctx.currentColor
// was supplied, unlike linear which defers via needsCurrentColor).
const RADIAL_COLOR_START_RE = /^(?:#|currentcolor\b|transparent\b|rgb[a]?\s*\(|hsl[a]?\s*\(|hwb\s*\(|oklch\s*\(|oklab\s*\(|lab\s*\(|lch\s*\(|color\s*\(|color-mix\s*\(|var\s*\()/i;
const RADIAL_COLOR_FN_WORDS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'oklch', 'oklab', 'lab', 'lch', 'color', 'color-mix', 'var']);

function parseRadialSizeToken(token, label) {
  const t = token.trim();
  if (t === '0') return { percent: 0, px: 0 };
  const pct = RADIAL_SIZE_PCT_RE.exec(t);
  if (pct) return { percent: toFiniteNumber(pct[1], `${label} size`) / 100, px: null };
  const px = RADIAL_SIZE_PX_RE.exec(t);
  if (px) return { percent: null, px: toFiniteNumber(px[1], `${label} size`) };
  if (/var\(/i.test(t) || MATH_FN_RE.test(t)) return { percent: null, px: null, symbolic: t };
  throw new RangeError(`radial-gradient: unsupported size '${token}' (expected % or px)`);
}

function parseRadialPositionPhrase(words) {
  const center = [0.5, 0.5];
  const localPx = [null, null];
  let xSet = false;
  let ySet = false;
  let pendingAxis = null;
  const tokens = [];
  for (const w of words) tokens.push(w);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const low = tok.toLowerCase();
    const takeOffset = () => {
      if (i + 1 >= tokens.length) return null;
      const nxt = tokens[i + 1];
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:%|px)?$/i.test(nxt) || /var\(|^(?:calc|clamp|min|max)\(/i.test(nxt) || nxt === '0') {
        i += 1;
        return nxt;
      }
      return null;
    };
    if (low === 'center') { i += 1; continue; }
    if (low === 'left') {
      const off = takeOffset();
      if (off !== null && off.endsWith('%')) center[0] = toFiniteNumber(off.slice(0, -1), 'radial at x') / 100;
      else if (off !== null && /px$/i.test(off)) localPx[0] = toFiniteNumber(off.replace(/px$/i, ''), 'radial at x');
      else if (off !== null) localPx[0] = toFiniteNumber(off, 'radial at x');
      else center[0] = 0;
      xSet = true; i += 1; continue;
    }
    if (low === 'right') {
      const off = takeOffset();
      if (off !== null && off.endsWith('%')) center[0] = 1 - toFiniteNumber(off.slice(0, -1), 'radial at x') / 100;
      else if (off !== null && /px$/i.test(off)) localPx[0] = toFiniteNumber(off.replace(/px$/i, ''), 'radial at x') * -1;
      else if (off !== null) localPx[0] = -toFiniteNumber(off, 'radial at x');
      else center[0] = 1;
      xSet = true; i += 1; continue;
    }
    if (low === 'top') {
      const off = takeOffset();
      if (off !== null && off.endsWith('%')) center[1] = toFiniteNumber(off.slice(0, -1), 'radial at y') / 100;
      else if (off !== null && /px$/i.test(off)) localPx[1] = toFiniteNumber(off.replace(/px$/i, ''), 'radial at y');
      else if (off !== null) localPx[1] = toFiniteNumber(off, 'radial at y');
      else center[1] = 0;
      ySet = true; i += 1; continue;
    }
    if (low === 'bottom') {
      const off = takeOffset();
      if (off !== null && off.endsWith('%')) center[1] = 1 - toFiniteNumber(off.slice(0, -1), 'radial at y') / 100;
      else if (off !== null && /px$/i.test(off)) localPx[1] = toFiniteNumber(off.replace(/px$/i, ''), 'radial at y') * -1;
      else if (off !== null) localPx[1] = -toFiniteNumber(off, 'radial at y');
      else center[1] = 1;
      ySet = true; i += 1; continue;
    }
    if (pendingAxis === null) pendingAxis = xSet ? 'y' : 'x';
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)%$/.test(tok)) {
      const v = toFiniteNumber(tok.slice(0, -1), 'radial at') / 100;
      if (pendingAxis === 'x' && !xSet) { center[0] = v; xSet = true; pendingAxis = 'y'; }
      else if (!ySet) { center[1] = v; ySet = true; }
      else if (!xSet) { center[0] = v; xSet = true; }
    } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)px$/i.test(tok) || tok === '0') {
      const v = tok === '0' ? 0 : toFiniteNumber(tok.replace(/px$/i, ''), 'radial at');
      if (pendingAxis === 'x' && !xSet) { localPx[0] = v; xSet = true; pendingAxis = 'y'; }
      else if (!ySet) { localPx[1] = v; ySet = true; }
      else if (!xSet) { localPx[0] = v; xSet = true; }
    } else {
      throw new RangeError(`radial-gradient: unsupported position token '${tok}'`);
    }
    i += 1;
  }
  return { center, centerPx: localPx, xSet, ySet };
}

export function parseRadialGradient(css, ctx) {
  if (typeof css !== 'string') throw new TypeError(`parseRadialGradient: expected CSS string, got ${typeof css}`);
  const label = (ctx && ctx.label) || 'radial-gradient';
  const fn = extractFunctionCall(normalizeNewlines(css).trim());
  if (!fn) throw new RangeError(`${label}: expected a complete radial-gradient(...) function, got ${JSON.stringify(css)}`);
  if (fn.name !== 'radial-gradient' && fn.name !== 'repeating-radial-gradient') {
    throw new RangeError(`${label}: unsupported gradient function '${fn.name}(...)' (expected radial-gradient)`);
  }
  const repeating = fn.name === 'repeating-radial-gradient';
  const rawParts = splitTopLevel(fn.args, ',');
  if (rawParts.length < 2 || rawParts.some((p) => p === '')) {
    throw new RangeError(`${label}: radial-gradient requires at least 2 non-empty color stops`);
  }
  let shape = 'ellipse';
  let extent = 'farthest-corner';
  let sizeTokens = [];
  let center = [0.5, 0.5];
  let centerPx = [null, null];
  let stopParts = rawParts;
  const firstWords = splitTopLevelWords(rawParts[0].trim());
  const firstToken = (extractLeadingColorToken(rawParts[0], `${label}.stops[0]`).colorToken || '').trim();
  const firstTokenLower = firstToken.toLowerCase();
  const firstIsColorFn = RADIAL_COLOR_FN_WORDS.has(firstTokenLower.replace(/\(.*$/, '').trim())
    || /^(?:rgb|rgba|hsl|hsla|hwb|oklch|oklab|lab|lch|color|color-mix|var)\s*\(/i.test(firstToken);
  const startsWithColor = firstToken.startsWith('#')
    || firstTokenLower === 'currentcolor'
    || firstTokenLower === 'transparent'
    || firstIsColorFn
    || RADIAL_COLOR_START_RE.test(rawParts[0].trim())
    || Object.prototype.hasOwnProperty.call(NAMED_COLORS, firstTokenLower);
  const isPreamble = !startsWithColor && firstWords.some((w) => {
    const l = w.toLowerCase();
    return RADIAL_SHAPES.has(l) || RADIAL_EXTENTS.has(l) || l === 'at' || RADIAL_POSITION_KEYWORDS.has(l) || /^[+-]?(?:\d+\.?\d*|\.\d+)(?:%|px)$/i.test(w);
  }) && (() => {
    try { parseColor(firstWords[0], { ...(ctx || {}), label: 'probe' }); return false; } catch { return true; }
  })();
  if (isPreamble) {
    const preambleWords = splitTopLevelWords(rawParts[0].trim());
    const atIdx = preambleWords.findIndex((w) => w.toLowerCase() === 'at');
    const shapeWords = atIdx >= 0 ? preambleWords.slice(0, atIdx) : preambleWords;
    const posWords = atIdx >= 0 ? preambleWords.slice(atIdx + 1) : [];
    for (const w of shapeWords) {
      const l = w.toLowerCase();
      if (RADIAL_SHAPES.has(l)) shape = l;
      else if (RADIAL_EXTENTS.has(l)) extent = l;
      else sizeTokens.push(w);
    }
    if (posWords.length) {
      const parsed = parseRadialPositionPhrase(posWords);
      center = parsed.center;
      centerPx = parsed.centerPx.slice();
    }
    stopParts = rawParts.slice(1);
  }
  const maxStops = validatedMaxStops(ctx ? ctx.maxStops : undefined, label);
  if (stopParts.length < 2) throw new RangeError(`${label}: expected at least 2 color stops, got ${stopParts.length}`);
  if (maxStops !== null && stopParts.length > maxStops) {
    throw new RangeError(`${label}: stop count ${stopParts.length} exceeds maxStops ${maxStops}`);
  }
  const entries = [];
  stopParts.forEach((part, stopIndex) => {
    const { colorToken, rest } = extractLeadingColorToken(part, `${label}.stops[${stopIndex}]`);
    const positionTokens = rest ? splitTopLevelWords(rest) : [];
    if (positionTokens.length > 2) throw new RangeError(`${label}.stops[${stopIndex}]: at most 2 positions allowed, got ${positionTokens.length}`);
    const isCurrent = colorToken.trim().toLowerCase() === 'currentcolor';
    let color = null;
    let needsCurrentColor = false;
    if (isCurrent && (!ctx || ctx.currentColor === undefined || ctx.currentColor === null)) needsCurrentColor = true;
    else color = parseColor(colorToken, { ...ctx, label: `${label}.stops[${stopIndex}].color` });
    const positions = positionTokens.length ? positionTokens.map((tok) => parseStopPositionToken(tok, `${label}.stops[${stopIndex}]`)) : [{ posKind: 'none', posPercent: null, posPxValue: null, posRaw: null }];
    for (const pos of positions) entries.push({ color: color ? color.slice() : null, colorRaw: colorToken, needsCurrentColor, ...pos });
  });
  if (entries.length < 2) throw new RangeError(`${label}: expected at least 2 expanded stops`);
  if (maxStops !== null && entries.length > maxStops) throw new RangeError(`${label}: expanded stop count ${entries.length} exceeds maxStops ${maxStops}`);
  const hasPx = entries.some((e) => e.posKind === 'px' || e.posKind === 'calc');
  const normPositions = hasPx ? null : resolveNormalizedPositions(entries, 1);
  const stops = entries.map((entry, idx) => {
    const pos = normPositions ? normPositions[idx] : (entry.posKind === 'percent' ? entry.posPercent : (entry.posKind === 'px' && entry.posPxValue === 0 ? 0 : null));
    return Object.freeze({
      color: entry.color ? Object.freeze(entry.color.slice()) : null,
      colorRaw: entry.colorRaw,
      needsCurrentColor: entry.needsCurrentColor,
      pos,
      posNorm: pos,
      posPercent: entry.posPercent,
      posPx: entry.posPxValue,
      posKind: entry.posKind,
      posRaw: entry.posRaw !== undefined ? entry.posRaw : null,
    });
  });
  const radiiPx = [null, null];
  const radiiPercent = [null, null];
  for (let i = 0; i < Math.min(2, sizeTokens.length); i += 1) {
    const s = parseRadialSizeToken(sizeTokens[i], label);
    if (s.symbolic) { /* deferred to spec: percent/px unresolved */ }
    radiiPx[i] = s.px;
    radiiPercent[i] = s.percent;
  }
  return Object.freeze({
    type: fn.name,
    repeating,
    shape,
    extent,
    center: Object.freeze(center.slice()),
    centerPx: Object.freeze(centerPx.slice()),
    radiiPx: Object.freeze(radiiPx),
    radiiPercent: Object.freeze(radiiPercent),
    stops: Object.freeze(stops),
    stopCount: stops.length,
    _entries: Object.freeze(entries.map((entry) => Object.freeze({ ...entry, color: entry.color ? Object.freeze(entry.color.slice()) : null }))),
  });
}

function radialRadiiFor(parsed, box, center) {
  const [boxW, boxH] = box;
  const cxAbs = center[0] * boxW;
  const cyAbs = center[1] * boxH;
  const dxL = Math.max(0, cxAbs);
  const dxR = Math.max(0, boxW - cxAbs);
  const dyT = Math.max(0, cyAbs);
  const dyB = Math.max(0, boxH - cyAbs);
  const extent = parsed.extent || 'farthest-corner';
  const shape = parsed.shape || 'ellipse';
  let rx;
  let ry;
  const rp = parsed.radiiPx || [null, null];
  const rPct = parsed.radiiPercent || [null, null];
  const hasExplicit = (rp[0] !== null && rp[0] !== undefined) || (rPct[0] !== null && rPct[0] !== undefined);
  if (hasExplicit) {
    rx = rp[0] !== null && rp[0] !== undefined ? rp[0] : (rPct[0] * boxW);
    ry = rp[1] !== null && rp[1] !== undefined ? rp[1] : (rp[0] !== null && rp[0] !== undefined ? rp[0] : (rPct[1] !== null && rPct[1] !== undefined ? rPct[1] * boxH : (rPct[0] * boxH)));
    if (shape === 'circle' && (rp[1] === null || rp[1] === undefined) && (rPct[1] === null || rPct[1] === undefined)) ry = rx;
  } else if (shape === 'circle') {
    let r;
    if (extent === 'closest-side') r = Math.min(dxL, dxR, dyT, dyB);
    else if (extent === 'farthest-side') r = Math.max(dxL, dxR, dyT, dyB);
    else {
      const cs = [Math.hypot(dxL, dyT), Math.hypot(dxL, dyB), Math.hypot(dxR, dyT), Math.hypot(dxR, dyB)];
      r = extent === 'closest-corner' ? Math.min(...cs) : Math.max(...cs);
    }
    rx = r; ry = r;
  } else if (extent === 'closest-side') { rx = Math.min(dxL, dxR); ry = Math.min(dyT, dyB); }
  else if (extent === 'farthest-side') { rx = Math.max(dxL, dxR); ry = Math.max(dyT, dyB); }
  else {
    const baseRx = extent === 'closest-corner' ? Math.min(dxL, dxR) : Math.max(dxL, dxR);
    const baseRy = extent === 'closest-corner' ? Math.min(dyT, dyB) : Math.max(dyT, dyB);
    const sRx = baseRx > 0 ? baseRx : 1;
    const sRy = baseRy > 0 ? baseRy : 1;
    const scales = [[dxL, dyT], [dxL, dyB], [dxR, dyT], [dxR, dyB]].map((q) => Math.hypot(q[0] / sRx, q[1] / sRy));
    const k = extent === 'closest-corner' ? Math.min(...scales) : Math.max(...scales);
    rx = baseRx * k; ry = baseRy * k;
  }
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) throw new RangeError('radial-gradient: non-finite radii');
  return [Math.max(rx, 0), Math.max(ry, 0)];
}

function buildRadialSpecFromParsed(parsed, prevColorResolver, options = {}) {
  let resolver = prevColorResolver;
  let opts = options || {};
  if (Array.isArray(resolver) || ArrayBuffer.isView(resolver)) {
    opts = typeof opts === 'object' && opts !== null && !Array.isArray(opts) ? { ...opts, box: opts.box || resolver } : { box: resolver };
    resolver = undefined;
  } else if (resolver && typeof resolver === 'object' && typeof resolver !== 'function') {
    const looksLikeCtx = resolver.box !== undefined || resolver.boxW !== undefined || resolver.width !== undefined
      || resolver.currentColor !== undefined || resolver.currentColorRaw !== undefined || resolver.resolveColor !== undefined
      || resolver.vars !== undefined || resolver.resolveVar !== undefined || resolver.resolveCalc !== undefined;
    if (looksLikeCtx) opts = { ...resolver, ...opts };
  }
  const ctx = opts.ctx || opts;
  const { box, explicit } = normalizeBoxInput(opts.box !== undefined ? opts.box : (opts.boxSize !== undefined ? opts.boxSize : opts.boxRect));
  const center = (parsed.centerPx && parsed.centerPx.some((v) => v !== null && v !== undefined))
    ? [parsed.centerPx[0] !== null && parsed.centerPx[0] !== undefined ? (parsed.centerPx[0] < 0 ? 1 + parsed.centerPx[0] / box[0] : parsed.centerPx[0] / box[0]) : parsed.center[0],
       parsed.centerPx[1] !== null && parsed.centerPx[1] !== undefined ? (parsed.centerPx[1] < 0 ? 1 + parsed.centerPx[1] / box[1] : parsed.centerPx[1] / box[1]) : parsed.center[1]]
    : parsed.center.slice();
  const radii = radialRadiiFor(parsed, box, center);
  if (!(radii[0] > 0) && !(radii[1] > 0)) throw new RangeError('radial-gradient: radii must be positive');
  let colorResolverFn = null;
  let currentColor = ctx.currentColor !== undefined ? ctx.currentColor : ctx.currentColorRaw;
  if (typeof resolver === 'function') colorResolverFn = resolver;
  else if (typeof resolver === 'string' || Array.isArray(resolver) || ArrayBuffer.isView(resolver)) currentColor = resolver;
  else if (resolver && typeof resolver === 'object') {
    if (typeof resolver.resolveColor === 'function') colorResolverFn = (token, info) => resolver.resolveColor(token, info);
    else if (typeof resolver.get === 'function') colorResolverFn = (token) => resolver.get(token);
    if (currentColor === undefined) currentColor = resolver.currentColor !== undefined ? resolver.currentColor : resolver.currentColorRaw;
  }
  if (colorResolverFn === null && typeof ctx.resolveColor === 'function') colorResolverFn = ctx.resolveColor;
  const colorCtx = { currentColor, vars: ctx.vars, resolveVar: ctx.resolveVar, resolveCalc: ctx.resolveCalc };
  const rawEntries = parsed._entries || parsed.stops.map((s) => ({
    color: s.color, colorRaw: s.colorRaw, needsCurrentColor: s.needsCurrentColor,
    posKind: s.posKind !== undefined && s.posKind !== null ? s.posKind : (s.posPercent !== null ? 'percent' : (s.posPx !== null ? 'px' : 'none')),
    posPercent: s.posPercent, posPxValue: s.posPx, posRaw: s.posRaw !== undefined ? s.posRaw : null,
  }));
  const entries = rawEntries.map((entry) => ({ ...entry, color: entry.color ? entry.color.slice() : null }));
  const resolvedColors = entries.map((entry, index) => {
    if (entry.color && !entry.needsCurrentColor) return entry.color;
    const token = entry.colorRaw;
    if (colorResolverFn) {
      let custom;
      for (let depth = 0; depth < 4; depth += 1) {
        const out = colorResolverFn(token, { index, stop: Object.freeze({ ...entry, color: entry.color ? Object.freeze(entry.color.slice()) : null }), currentColor, gradient: parsed });
        if (out === undefined || out === null) break;
        if (typeof out === 'string' && out.trim().toLowerCase() === 'currentcolor') {
          if (currentColor !== undefined && currentColor !== null) return parseColor(String(out), { ...colorCtx, label: `gradient stop[${index}]` });
          custom = out; continue;
        }
        if (typeof out === 'string') return parseColor(out, { ...colorCtx, label: `gradient stop[${index}]` });
        return parseColor(out, { label: `gradient stop[${index}]` });
      }
      if (custom !== undefined) throw new Error(`gradient stop[${index}]: color resolver left '${token}' unresolved`);
    }
    return parseColor(token, { ...colorCtx, label: `gradient stop[${index}]` });
  });
  const rx = radii[0] > 0 ? radii[0] : radii[1];
  const resolvedEntries = entries.map((entry, index) => {
    if (entry.posKind !== 'calc') return entry;
    const px = resolveCalcStopPx(entry, rx, { ...ctx, ...colorCtx }, `gradient stop[${index}]`);
    return { ...entry, posKind: 'px', posPercent: null, posPxValue: px };
  });
  const hasPx = resolvedEntries.some((e) => e.posKind === 'px');
  const normPositions = hasPx ? resolveNormalizedPositions(resolvedEntries, rx) : resolveNormalizedPositions(resolvedEntries, 1);
  const requestedMaxStops = validatedMaxStops(opts.maxStops, 'radial-gradient');
  const maxStops = requestedMaxStops !== null ? requestedMaxStops : MAX_GRADIENT_STOPS;
  if (resolvedColors.length < 2 || resolvedColors.length > maxStops || maxStops > MAX_GRADIENT_STOPS) {
    throw new RangeError(`radial-gradient: encoded stop count must be 2..${MAX_GRADIENT_STOPS}, got ${resolvedColors.length}`);
  }
  const repeat = parsed.repeating ? Math.max(...normPositions) : 0;
  if (parsed.repeating && !(repeat > 0)) throw new RangeError('repeating-radial-gradient: repeat span must be positive');
  return {
    box: [box[0], box[1]],
    center,
    radii,
    rx: radii[0],
    ry: radii[1],
    shape: parsed.shape,
    extent: parsed.extent,
    repeat,
    kind: parsed.repeating ? 1 : 0,
    repeating: parsed.repeating,
    stops: resolvedColors.map((color, i) => ({ color: color.slice(), pos: normPositions[i] })),
  };
}

export function radialGradientSpec(cssGradient, prevColorResolver, options) {
  const parsed = typeof cssGradient === 'string'
    ? parseRadialGradient(cssGradient, gradientParseCtx(prevColorResolver, options))
    : cssGradient;
  return buildRadialSpecFromParsed(parsed, prevColorResolver, options);
}

export function encodeRadialGradientRow(spec) {
  if (!spec || typeof spec !== 'object') throw new TypeError('encodeRadialGradientRow: expected spec object');
  const box = spec.box && spec.box.length === 2 ? Array.from(spec.box).map((v, i) => finiteRadial(v, `spec.box[${i}]`)) : null;
  const center = spec.center && spec.center.length === 2 ? Array.from(spec.center).map((v, i) => finiteRadial(v, `spec.center[${i}]`)) : null;
  const radii = spec.radii && spec.radii.length === 2 ? Array.from(spec.radii).map((v, i) => finiteRadial(v, `spec.radii[${i}]`)) : null;
  if (!box || !center || !radii) throw new TypeError('encodeRadialGradientRow: box, center and radii are required');
  if (!Array.isArray(spec.stops) || spec.stops.length < 2 || spec.stops.length > MAX_GRADIENT_STOPS) {
    throw new RangeError(`encodeRadialGradientRow: expected 2..${MAX_GRADIENT_STOPS} stops, got ${spec.stops ? spec.stops.length : spec.stops}`);
  }
  const repeat = spec.repeat === undefined ? 0 : finiteRadial(spec.repeat, 'spec.repeat');
  const stopCount = spec.stops.length;
  const row = new Float32Array(PARAM_ROW_FLOATS);
  row[GRADIENT_SLOTS.rowKind] = PARAM_ROW_KIND.GRADIENT_RADIAL;

  row[GRADIENT_SLOTS.fieldCount] = stopCount * GRADIENT_SLOTS.stopStride;
  row[GRADIENT_SLOTS.versionTag] = 1;
  row[GRADIENT_SLOTS.reserved] = 0;
  row[GRADIENT_SLOTS.boxW] = box[0];
  row[GRADIENT_SLOTS.boxH] = box[1];
  row[6] = center[0];
  row[7] = center[1];
  row[8] = radii[0];
  row[9] = radii[1];
  row[10] = spec.originOffset && spec.originOffset[1] !== undefined ? finiteRadial(spec.originOffset[1], 'originOffset[1]') : 0;
  row[GRADIENT_SLOTS.repeat] = repeat;
  row[GRADIENT_SLOTS.stopCount] = stopCount;
  for (let i = 0; i < stopCount; i += 1) {
    const stop = spec.stops[i];
    if (!stop || !Array.isArray(stop.color) || stop.color.length !== 4) throw new TypeError(`encodeRadialGradientRow: stop[${i}].color must be [r, g, b, a]`);
    const base = GRADIENT_SLOTS.stopBase + i * GRADIENT_SLOTS.stopStride;
    for (let c = 0; c < 4; c += 1) row[base + c] = finiteRadial(stop.color[c], `stop[${i}].color[${c}]`);
    const stopPos = finiteRadial(stop.pos, `stop[${i}].pos`);
    if (stopPos < 0) throw new RangeError(`stop[${i}].pos must be >= 0, got ${stopPos}`);
    row[base + 4] = stopPos;
  }
  return row;
}

function finiteRadial(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new RangeError(`${label}: expected finite number, got ${value}`);
  return value;
}

export function decodeRadialGradientRow(row) {
  if (!row || row.length !== PARAM_ROW_FLOATS) throw new RangeError(`decodeRadialGradientRow: expected Float32Array(${PARAM_ROW_FLOATS})`);
  const rowKind = row[GRADIENT_SLOTS.rowKind];
  if (rowKind !== PARAM_ROW_KIND.GRADIENT_RADIAL) throw new Error(`decodeRadialGradientRow: unsupported rowKind ${rowKind}`);
  const rawStopCount = row[GRADIENT_SLOTS.stopCount];
  if (!Number.isFinite(rawStopCount) || !Number.isInteger(rawStopCount)) throw new Error(`decodeRadialGradientRow: invalid stopCount ${rawStopCount}`);
  const stopCount = rawStopCount;
  if (stopCount < 1 || stopCount > MAX_GRADIENT_STOPS) throw new Error(`decodeRadialGradientRow: invalid stopCount ${stopCount}`);
  const stops = [];
  for (let i = 0; i < stopCount; i += 1) {
    const base = GRADIENT_SLOTS.stopBase + i * GRADIENT_SLOTS.stopStride;
    stops.push({ color: [row[base], row[base + 1], row[base + 2], row[base + 3]], pos: row[base + 4] });
  }
  return {
    rowKind,
    fieldCount: row[GRADIENT_SLOTS.fieldCount],
    versionTag: row[GRADIENT_SLOTS.versionTag],
    reserved: row[GRADIENT_SLOTS.reserved],
    box: [row[GRADIENT_SLOTS.boxW], row[GRADIENT_SLOTS.boxH]],
    center: [row[6], row[7]],
    radii: [row[8], row[9]],
    repeat: row[GRADIENT_SLOTS.repeat],
    stopCount,
    stops,
  };
}

// Field-mapper decode dispatch (P2-1): the prototype decodeGradientRow only
// accepts rowKind 0x01 and throws on radial rows. This wrapper keeps the
// linear contract byte-identical (delegates to the prototype decoder) and
// routes 0x02 rows to decodeRadialGradientRow, so consumers re-exported from
// field-mapper/index.mjs never get a garbled linear projection or a throw for
// a well-formed radial row. Unknown kinds still throw via the linear path.
export function decodeGradientRow(row) {
  if (!row || row.length !== PARAM_ROW_FLOATS) {
    throw new RangeError(`decodeGradientRow: expected Float32Array(${PARAM_ROW_FLOATS})`);
  }
  if (row[GRADIENT_SLOTS.rowKind] === PARAM_ROW_KIND.GRADIENT_RADIAL) {
    return decodeRadialGradientRow(row);
  }
  return decodeLinearGradientRow(row);
}

export function packGradientRow(cssGradient, prevColorResolver, options) {
  if (typeof cssGradient === 'string') {
    const head = cssGradient.trim().toLowerCase();
    const fnName = /^(?:-?(?:webkit|moz|ms)-)?(repeating-)?(linear|radial)(?:-gradient)?\s*\(/.exec(head);
    if (fnName && fnName[2] === 'radial') {
      return encodeRadialGradientRow(radialGradientSpec(cssGradient, prevColorResolver, options));
    }
    if (fnName && fnName[2] === 'conic') throw new RangeError('conic-gradient: unsupported gradient function');
  }
  return packLinearGradientRow(cssGradient, prevColorResolver, options);
}

export function parseGradient(css, ctx) {
  if (typeof css !== 'string') throw new TypeError(`parseGradient: expected CSS string, got ${typeof css}`);
  const head = css.trim().toLowerCase();
  if (/^conic-gradient\(/.test(head) || /^repeating-conic-gradient\(/.test(head)) {
    throw new RangeError('parseGradient: conic-gradient is unsupported in the field-mapper slot compiler');
  }
  if (/^(?:radial-gradient|repeating-radial-gradient)\s*\(/.test(head)) return parseRadialGradient(css, ctx);
  return parseLinearGradient(css, ctx);
}

export function packLinearGradientRow(cssGradient, prevColorResolver, options) {
  const parsed = typeof cssGradient === 'string'
    ? parseLinearGradient(cssGradient, gradientParseCtx(prevColorResolver, options))
    : (cssGradient && Array.isArray(cssGradient.stops) ? cssGradient : null);
  if (!parsed) {
    throw new TypeError('packLinearGradientRow: expected a linear-gradient(...) CSS string or parsed gradient object');
  }
  const spec = buildGradientSpecFromParsed(parsed, prevColorResolver, options);
  return encodeGradientRow(spec);
}

export function linearGradientSpec(cssGradient, prevColorResolver, options) {
  const parsed = typeof cssGradient === 'string'
    ? parseLinearGradient(cssGradient, gradientParseCtx(prevColorResolver, options))
    : cssGradient;
  return buildGradientSpecFromParsed(parsed, prevColorResolver, options);
}

const HASH_F32 = new Float32Array(1);
const HASH_U32 = new Uint32Array(HASH_F32.buffer);

function canonicalF32Bits(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite f32 number, got ${String(value)}`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) throw new RangeError(`${label}: value overflows float32: ${value}`);
  HASH_F32[0] = rounded === 0 ? 0 : rounded;
  return HASH_U32[0] >>> 0;
}

export function normalizeParamRow(row, label = 'paramRow') {
  if (!row || (typeof row.length !== 'number') || row.length !== PARAM_ROW_FLOATS) {
    throw new RangeError(`${label}: expected ${PARAM_ROW_FLOATS}-slot numeric array`);
  }
  const out = new Float32Array(PARAM_ROW_FLOATS);
  for (let i = 0; i < PARAM_ROW_FLOATS; i += 1) {
    const bits = canonicalF32Bits(row[i], `${label}[${i}]`);
    HASH_U32[0] = bits;
    out[i] = HASH_F32[0];
  }
  return out;
}

export function hashGradientRow(row) {
  if (!row || (typeof row.length !== 'number') || row.length !== PARAM_ROW_FLOATS) {
    throw new RangeError(`row: expected ${PARAM_ROW_FLOATS}-slot numeric array`);
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < PARAM_ROW_FLOATS; i += 1) {
    const word = canonicalF32Bits(row[i], `row[${i}]`);
    for (let b = 0; b < 4; b += 1) {
      hash ^= (word >>> (b * 8)) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return hash >>> 0;
}

export function hashRowContent(row) {
  return hashGradientRow(row);
}

function sameRowBits(a, b) {
  for (let i = 0; i < PARAM_ROW_FLOATS; i += 1) {
    if (canonicalF32Bits(a[i], 'row') !== canonicalF32Bits(b[i], 'row')) return false;
  }
  return true;
}

/**
 * Fixed-size RGBA32F parameter table (128 floats = 32 texels per row).
 *
 * Semantics (fixed across this class):
 * - `capacity` is the total texture row count: every valid row index r satisfies 0 <= r < capacity,
 *   and `this.data` / `build().data` always holds `capacity * 128` floats (`build().height === capacity`).
 * - `firstRow` (default 0) is the starting index for dynamic allocation; only rows in [firstRow, capacity)
 *   are assignable by intern(), so usable slot count is `capacity - firstRow`. Rows [0, firstRow) stay
 *   reserved (e.g. row 0 for "no parameter texture" sentinel) and cannot be returned by intern().
 * - `rowCount` and `build().rowCount` report the number of currently occupied entries (active rows),
 *   matching ParamTableBuilder.build().rowCount in prototypes/batch/param-table.mjs, while `capacity`
 *   is returned alongside for fixed-height texture upload.
 * - `textureData` / `this.data` is the live backing store (shared by design for zero-copy upload);
 *   `build().data` and `getRow()` return independent copies. `rowSubarray()` returns a live view
 *   into the backing store, so writes through it are visible in `build()` output until the next
 *   `intern()`/`release()` on that row replaces or clears it.
 */
export class GradientParamTable {
  constructor(capacityOrOptions = 64, maybeOptions = {}) {
    let capacity;
    let options;
    if (typeof capacityOrOptions === 'number') {
      capacity = capacityOrOptions;
      options = maybeOptions || {};
    } else if (capacityOrOptions && typeof capacityOrOptions === 'object') {
      options = capacityOrOptions;
      capacity = options.capacity !== undefined ? options.capacity : options.maxRows;
    } else {
      throw new TypeError('GradientParamTable: constructor expects (capacity, options?) or { capacity }');
    }
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`GradientParamTable: capacity must be a positive integer, got ${String(capacity)}`);
    }
    const firstRow = options.firstRow !== undefined ? options.firstRow : 0;
    if (!Number.isInteger(firstRow) || firstRow < 0 || firstRow >= capacity) {
      throw new RangeError(`GradientParamTable: firstRow must be in [0, ${capacity}), got ${firstRow}`);
    }
    this.capacity = capacity;
    this.maxRows = capacity;
    this.firstRow = firstRow;
    this.data = new Float32Array(capacity * PARAM_ROW_FLOATS);
    this._rows = new Array(capacity).fill(null);
    this._entries = new Array(capacity).fill(null);
    this._buckets = new Map();
    this._size = 0;
  }

  static hashRow(row) {
    return hashGradientRow(row);
  }

  static normalizeRow(row) {
    return normalizeParamRow(row);
  }

  get size() {
    return this._size;
  }

  get rowCount() {
    return this._size;
  }

  get freeCount() {
    return (this.capacity - this.firstRow) - this._size;
  }

  get isFull() {
    return this.freeCount === 0;
  }

  get textureData() {
    return this.data;
  }

  _rowFromInput(input, prevColorResolver, options) {
    if (typeof input === 'string') return packGradientRow(input, prevColorResolver, options);
    if (input && typeof input === 'object' && Array.isArray(input.stops)) {
      if (input.stops.some((s) => typeof s.pos !== 'number')) {
        throw new TypeError('GradientParamTable: gradient spec stops must carry numeric pos (or pass a CSS string)');
      }
      const isRadialSpec = input.center !== undefined || input.radii !== undefined || input.shape !== undefined || input.extent !== undefined;
      const row = isRadialSpec ? encodeRadialGradientRow(input) : encodeGradientRow(input);
      return normalizeParamRow(row);
    }
    if (input && typeof input === 'object' && input.row) return this._rowFromInput(input.row, prevColorResolver, options);
    return normalizeParamRow(input);
  }

  _findEntry(row) {
    const hash = hashGradientRow(row);
    const bucket = this._buckets.get(hash);
    if (!bucket) return null;
    for (const entry of bucket) {
      if (entry.row && sameRowBits(entry.row, row)) return entry;
    }
    return null;
  }

  lookup(input, prevColorResolver, options) {
    const row = this._rowFromInput(input, prevColorResolver, options);
    const existing = this._findEntry(row);
    return existing ? existing.index : undefined;
  }

  has(input, prevColorResolver, options) {
    return this.lookup(input, prevColorResolver, options) !== undefined;
  }

  intern(input, prevColorResolver, options) {
    const row = this._rowFromInput(input, prevColorResolver, options);
    const existing = this._findEntry(row);
    if (existing) return existing.index;

    let target = -1;
    for (let i = this.firstRow; i < this.capacity; i += 1) {
      if (this._rows[i] === null) {
        target = i;
        break;
      }
    }
    if (target === -1) {
      throw new RangeError(`GradientParamTable: row capacity exhausted (capacity=${this.capacity}, firstRow=${this.firstRow}, occupied=${this._size}); refusing to overwrite live parameter rows`);
    }

    const stored = Float32Array.from(row);
    this._rows[target] = stored;
    this.data.set(stored, target * PARAM_ROW_FLOATS);
    const entry = { index: target, row: stored, hash: hashGradientRow(stored), refs: 0 };
    this._entries[target] = entry;
    let bucket = this._buckets.get(entry.hash);
    if (!bucket) {
      bucket = [];
      this._buckets.set(entry.hash, bucket);
    }
    bucket.push(entry);
    this._size += 1;
    return target;
  }

  internGradient(cssGradient, prevColorResolver, options) {
    return this.intern(cssGradient, prevColorResolver, options);
  }

  addGradient(input, prevColorResolver, options) {
    return this.intern(input, prevColorResolver, options);
  }

  addRow(row) {
    return this.intern(row);
  }

  retain(input, prevColorResolver, options) {
    const index = this.intern(input, prevColorResolver, options);
    this._entries[index].refs += 1;
    return index;
  }

  release(rowIndex, options = {}) {
    if (!Number.isInteger(rowIndex) || rowIndex < this.firstRow || rowIndex >= this.capacity) {
      throw new RangeError(`GradientParamTable.release: invalid row index ${rowIndex} (allocatable range [${this.firstRow}, ${this.capacity}))`);
    }
    const entry = this._entries[rowIndex];
    if (!entry) return false;
    if (options.force !== true && entry.refs > 0) {
      entry.refs -= 1;
      if (entry.refs > 0) return false;
    }
    const bucket = this._buckets.get(entry.hash);
    if (bucket) {
      const pos = bucket.indexOf(entry);
      if (pos !== -1) bucket.splice(pos, 1);
      if (bucket.length === 0) this._buckets.delete(entry.hash);
    }
    this._rows[rowIndex] = null;
    this._entries[rowIndex] = null;
    this.data.fill(0, rowIndex * PARAM_ROW_FLOATS, (rowIndex + 1) * PARAM_ROW_FLOATS);
    this._size -= 1;
    return true;
  }

  free(rowIndex, options = {}) {
    return this.release(rowIndex, { ...options, force: true });
  }

  clear() {
    for (let i = this.firstRow; i < this.capacity; i += 1) {
      if (this._entries[i]) this.release(i, { force: true });
    }
    return this;
  }

  getRow(rowIndex) {
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= this.capacity) {
      throw new RangeError(`GradientParamTable.getRow: row index ${rowIndex} out of range [0, ${this.capacity})`);
    }
    return this._rows[rowIndex] ? Float32Array.from(this._rows[rowIndex]) : null;
  }

  rowSubarray(rowIndex) {
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= this.capacity) {
      throw new RangeError(`GradientParamTable.rowSubarray: row index ${rowIndex} out of range [0, ${this.capacity})`);
    }
    return this.data.subarray(rowIndex * PARAM_ROW_FLOATS, (rowIndex + 1) * PARAM_ROW_FLOATS);
  }

  rowHash(rowIndex) {
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= this.capacity) {
      throw new RangeError(`GradientParamTable.rowHash: row index ${rowIndex} out of range [0, ${this.capacity})`);
    }
    const row = this._rows[rowIndex];
    if (!row) throw new RangeError(`GradientParamTable.rowHash: row ${rowIndex} is not allocated`);
    return hashGradientRow(row);
  }

  hashRow(rowIndexOrRow) {
    if (typeof rowIndexOrRow === 'number') return this.rowHash(rowIndexOrRow);
    return hashGradientRow(normalizeParamRow(rowIndexOrRow));
  }

  build() {
    return {
      width: PARAM_TEXELS_PER_ROW,
      height: this.capacity,
      floatsPerRow: PARAM_ROW_FLOATS,
      // Matches ParamTableBuilder.build().rowCount = number of written/occupied rows;
      // `height` and `capacity` carry the fixed texture row height for texImage2D.
      rowCount: this._size,
      capacity: this.capacity,
      data: Float32Array.from(this.data),
    };
  }

  toTextureData() {
    return this.build();
  }
}

export function createGradientParamTable(capacityOrOptions, maybeOptions) {
  return new GradientParamTable(capacityOrOptions, maybeOptions);
}
