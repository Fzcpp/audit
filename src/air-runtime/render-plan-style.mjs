/**
 * AIR runtime RenderPlan style normalization: StyleRecord v1/v2 rows, box extras, text
 * decoration/selection/stroke/shadow/fill, font-family lists, object-fit geometry, filters and
 * viewport normalization. Pure functions; no host globals.
 */

import {
  AUX_NONE,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_KIND,
  STYLE_V2_REV0_RESERVED_WORDS,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD } from '../air-style/style-record-v2-emit.mjs';
import {
  OVERFLOW_WRAP_KEYWORDS,
  WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS,
  parseAnimationShorthand,
  parseColor,
  parseFontStyle,
  parseLength,
  parseShadowList,
  parseTransitionShorthand,
  resolveLength,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
  splitTopLevel,
  splitValueTokens,
} from '../air-style/values.mjs';
import { buildFilterState } from '../air-composite/filters.mjs';
import { classifyLayerBlendMode, LINEAR_BLEND_MODES } from '../air-composite/group-layer.mjs';
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  LEGACY_DISPLAY_NAME_BY_CODE,
  LEGACY_OVERFLOW_NAME_BY_CODE,
  LEGACY_TEXT_ALIGN_CODE_BY_NAME,
  LEGACY_WHITE_SPACE_CODE_BY_NAME,
  OBJECT_FIT,
  V2_DISPLAY_KEYWORD_SET,
  V2_DISPLAY_NAME,
  V2_OVERFLOW_NAME,
  V2_TEXT_ALIGN_NAME,
  V2_WHITE_SPACE_NAME,
  StyleRecordV2NormalizeError,
  attachStyleV2Meta,
  backdropBlurFromFilterChain,
  clamp01,
  clipPathFromV2Row,
  finiteOr,
  formatFontFamilyList,
  legacyBackgroundLayersFromV2Row,
  legacyGradientFromV2Row,
  meaningfulFontVariantNumeric,
  normalizeColor4,
  normalizeFontWeight,
  normalizeObjectFit,
  normalizeStyleRecordV2Only,
  normalizeStyleV2Context,
  parseFontFamilyList,
  parseFontFamilyName,
  readV2F32,
  v2AnimationStyleFromRow,
  v2ClipPathsAgree,
  v2FilterChainFromRow,
  v2ImagesRowDecoded,
  v2InternerValue,
  v2NumberClose,
  v2Rev1TransformPctFlagsFromRow,
  v2Rev2ExtrasStyleFields,
  v2RowState,
  v2ShadowLayerSplit,
  v2TextExtrasRowDecoded,
  v2TransformCanonical,
  v2TransformIsIdentity,
  v2TransformOriginFromRow,
  v2TransformRecordFromRow,
} from './style-record-v2-normalize.mjs';

import {
  BORDER_STYLE_BY_NAME,
  DEFAULT_COLOR,
  RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE as DEFAULT_ROOT_FONT_SIZE,
  DEFAULT_UV,
  DISPLAY_BY_NAME,
  OVERFLOW_BY_NAME,
  VISIBILITY_BY_NAME,
  ZERO4,
  cloneExtraValue,
  enumFrom,
  enumKeyName,
  exactInt,
  isStyleRecord,
  matrixRecordCoeffs,
  normalizeMatrix,
  normalizeRadius,
  normalizeRect,
  normalizeSides4,
  resolveSideRef,
} from './render-plan-base.mjs';
import { createGlyphsUnavailableError } from './render-plan-view.mjs';

export { OBJECT_FIT, backdropBlurFromFilterChain, formatFontFamilyList, normalizeColor4, parseFontFamilyList, parseFontFamilyName } from './style-record-v2-normalize.mjs';


// M1474: CSS `mix-blend-mode` / `isolation` group isolation. The accepted
// keyword set is the 15 CSS Compositing and Blending Level 1 blend keywords
// plus `plus-lighter` (group-layer fixed-function alias), each gated through
// air-composite group-layer's `classifyLayerBlendMode` support verdict.
// Unsupported keywords fail the plan build with a typed RenderContractError
// (blueprint §4.5) instead of silently degrading to `normal`.
const MIX_BLEND_GROUP_KEYWORDS = new Set(['normal', ...LINEAR_BLEND_MODES, 'plus-lighter']);


const MIX_BLEND_STYLE_KEYS = Object.freeze(['mixBlendMode', 'mix-blend-mode', 'mix_blend_mode']);

const ISOLATION_STYLE_KEYS = Object.freeze(['isolation']);


function readKeyedPaintField(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (let i = 0; i < keys.length; i++) {
    try {
      const value = source[keys[i]];
      if (value !== undefined && value !== null) return value;
    } catch (_keyedPaintReadError) { /* hostile getter: treat as absent */ }
  }
  return undefined;
}


function normalizeMixBlendModePaint(raw) {
  if (raw === undefined || raw === null) return 'normal';
  if (typeof raw !== 'string') return raw;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'normal' : token;
}


function normalizeIsolationPaint(raw) {
  if (raw === undefined || raw === null) return 'auto';
  if (typeof raw !== 'string') return raw;
  const token = raw.trim().toLowerCase();
  return token === '' ? 'auto' : token;
}


/**
 * Pure (M1474): whether a `mix-blend-mode` keyword is supported by the group
 * execution path. CSS Compositing Level 1 keywords (plus `plus-lighter`) must
 * also classify as supported through air-composite group-layer's
 * `classifyLayerBlendMode` (the same table `beginGroup` enforces). Never throws.
 */
export function isSupportedMixBlendModeKeyword(keyword) {
  if (typeof keyword !== 'string') return false;
  const token = keyword.trim().toLowerCase();
  if (!MIX_BLEND_GROUP_KEYWORDS.has(token)) return false;
  try {
    return classifyLayerBlendMode(token).supported === true;
  } catch (_blendClassifyError) {
    return false;
  }
}


function describeContractValue(value) {
  try {
    if (typeof value === 'string') {
      const trimmed = value.length > 64 ? `${value.slice(0, 64)}...` : value;
      return JSON.stringify(trimmed);
    }
    const rendered = String(value);
    return `${typeof value} ${rendered.length > 64 ? `${rendered.slice(0, 64)}...` : rendered}`;
  } catch (_describeError) {
    return 'unreadable';
  }
}


function blendIsolationContractError(nodeId, field, value, reason) {
  return new RenderContractError([{
    index: null,
    nodeId: nodeId === undefined || nodeId === null || nodeId < 0 ? null : nodeId,
    field,
    reason,
    valueSummary: describeContractValue(value),
  }], 0);
}


export function resolveBlendIsolationForStyle(style, nodeId) {
  const rawMix = style && style.mixBlendMode !== undefined ? style.mixBlendMode : 'normal';
  const mixToken = typeof rawMix === 'string' ? rawMix.trim().toLowerCase() : rawMix;
  const mixBlendMode = mixToken === '' ? 'normal' : mixToken;
  if (!isSupportedMixBlendModeKeyword(mixBlendMode)) {
    throw blendIsolationContractError(
      nodeId,
      'mix-blend-mode',
      rawMix,
      `unsupported mix-blend-mode keyword (group-layer classifyLayerBlendMode reports unsupported; supported: normal, ${LINEAR_BLEND_MODES.join(', ')}, plus-lighter)`,
    );
  }
  const rawIsolation = style && style.isolation !== undefined ? style.isolation : 'auto';
  const isolationToken = typeof rawIsolation === 'string' ? rawIsolation.trim().toLowerCase() : rawIsolation;
  const isolation = isolationToken === '' ? 'auto' : isolationToken;
  if (isolation !== 'auto' && isolation !== 'isolate') {
    throw blendIsolationContractError(nodeId, 'isolation', rawIsolation, 'unsupported isolation keyword (supported: auto, isolate)');
  }
  return { mixBlendMode, isolation };
}


// M1461: adapt one canonical air-style `parseShadowList` layer record
// (`{ offsetX, offsetY, blur, spread, color: { r, g, b, a }, inset }`) to the
// runtime shadow layer shape (`{ x, y, blur, spread, color: [r, g, b, a],
// inset }`). Geometry is finitized with blur clamped >= 0 and color channels
// clamped to 0..1, matching the legacy hand-written mapping.
export function canonicalShadowLayerToRuntimeLayer(layer) {
  const c = layer && typeof layer.color === 'object' && layer.color !== null ? layer.color : null;
  return {
    x: finiteOr(layer ? layer.offsetX : 0, 0),
    y: finiteOr(layer ? layer.offsetY : 0, 0),
    blur: Math.max(0, finiteOr(layer ? layer.blur : 0, 0)),
    spread: finiteOr(layer ? layer.spread : 0, 0),
    color: [
      clamp01(c ? Number(c.r) : 0),
      clamp01(c ? Number(c.g) : 0),
      clamp01(c ? Number(c.b) : 0),
      clamp01(c ? Number(c.a) : 0),
    ],
    inset: !!(layer && layer.inset === true),
  };
}


// CSS `text-shadow` declaration strings (`0 0 36px rgba(255, 203, 99, .18)`,
// `0 0 28px rgba(...), 0 4px 0 rgba(...)`, `none`) normalize through
// air-style's canonical `parseShadowList` owner. The static normalizer has no
// layout context, so only px lengths resolve (relative units reject the
// declaration), matching the animated endpoint parser. Spread/inset reject
// the declaration (CSS text-shadow has neither). Layered `{ x, y, blur,
// color }` output keeps the blur radius intact for glyph items and the
// renderer repack.
function parseTextShadowCssString(raw) {
  const text = String(raw).trim();
  if (!text || text.toLowerCase() === 'none') return [];
  let parsed = null;
  try {
    parsed = parseShadowList(text, { currentColor: { r: 0, g: 0, b: 0, a: 1 } });
  } catch (_e) {
    return [];
  }
  if (!Array.isArray(parsed) || shadowHasPercentageLength(text)) return [];
  const out = [];
  for (const layer of parsed) {
    if (!layer || typeof layer !== 'object') return [];
    if (layer.inset === true || (Number.isFinite(layer.spread) && layer.spread !== 0)) return [];
    const x = Number(layer.offsetX);
    const y = Number(layer.offsetY);
    const blur = Number(layer.blur);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || blur < 0) continue;
    const runtime = canonicalShadowLayerToRuntimeLayer(layer);
    if (!runtime.color.every(Number.isFinite) || !(runtime.color[3] > 0)) continue;
    out.push({ x: runtime.x, y: runtime.y, blur: runtime.blur, color: runtime.color });
  }
  return out;
}


// M700 (M684 F6): normalize one static `text-shadow` layer list into the
// runtime form `[{ x, y, blur, color: [r,g,b,a] }]` (spread/inset dropped:
// neither exists for text-shadow). Accepts resolver shapes
// (`{ offsetX, offsetY, blur, color: {r,g,b,a} }`), runtime shapes
// (`{ x, y, blur, color: [r,g,b,a] }`), flat tuples
// `[x, y, blur, spread, color]`, grouped side-table entries
// (`{ textShadow: [...] }`), and CSS declaration strings. Colors read through
// normalizeColor4 (string colors rejected inside layer objects, like
// normalizeTextStrokeRecord). Returns [] for absent/malformed input; layers
// with non-finite geometry or a fully transparent/unparseable color are
// dropped. Never throws.
export function normalizeTextShadowLayers(raw) {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'string') return parseTextShadowCssString(raw);
  const toLayer = (layer) => {
    try {
      if (!layer || typeof layer !== 'object') return null;
      let x;
      let y;
      let blur;
      let colorRaw;
      if (Array.isArray(layer) || ArrayBuffer.isView(layer)) {
        x = Number(layer[0]);
        y = Number(layer[1]);
        blur = Math.max(0, finiteOr(Number(layer[2]), 0));
        colorRaw = layer[4];
      } else {
        x = Number(layer.x !== undefined ? layer.x : layer.offsetX);
        y = Number(layer.y !== undefined ? layer.y : layer.offsetY);
        const blurRaw = layer.blur !== undefined ? layer.blur
          : (layer.blurRadius !== undefined ? layer.blurRadius : 0);
        blur = Math.max(0, finiteOr(blurRaw, 0));
        colorRaw = layer.color;
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur)) return null;
      let color = null;
      if (colorRaw !== undefined && colorRaw !== null) {
        try { color = normalizeColor4(colorRaw, null); } catch (_e) { color = null; }
      }
      if (!color) color = [0, 0, 0, 1];
      if (!(color[3] > 0)) return null;
      return { x, y, blur, color };
    } catch (_e) {
      return null;
    }
  };
  try {
    if (Array.isArray(raw.textShadow)) return normalizeTextShadowLayers(raw.textShadow);
  } catch (_e) {
    return [];
  }
  let list;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const first = raw.length > 0 ? raw[0] : undefined;
    if (first !== undefined && first !== null && typeof first === 'object'
      && !Array.isArray(first) && !ArrayBuffer.isView(first)) {
      list = raw;
    } else if (typeof first === 'number') {
      list = [raw];
    } else if (Array.isArray(first) || ArrayBuffer.isView(first)) {
      list = raw;
    } else {
      return [];
    }
  } else if (raw && typeof raw === 'object') {
    list = [raw];
  } else {
    return [];
  }
  const out = [];
  for (const layer of list) {
    const normalized = toLayer(layer);
    if (normalized) out.push(normalized);
  }
  return out;
}


const WHITE_SPACE_KEYWORD_SET = new Set(WHITE_SPACE_KEYWORDS);

const WORD_BREAK_KEYWORD_SET = new Set(WORD_BREAK_KEYWORDS);

const OVERFLOW_WRAP_KEYWORD_SET = new Set(OVERFLOW_WRAP_KEYWORDS);


function normalizeBoxKeyword(value, allowed) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return allowed.has(low) ? low : null;
}


function normalizeBoxFontStyle(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  if (low === 'normal' || low === 'italic' || low === 'oblique') return low;
  const parsed = parseFontStyle(value);
  return parsed === 'normal' || parsed === 'italic' || parsed === 'oblique' ? parsed : null;
}


// M184: the typography keywords stay off the normalized BoxExtras record
// (M775/M819 contract: normalizeBoxExtras drops fontStyle/whiteSpace/
// wordBreak/overflowWrap) and are read through this helper by the v2
// consistency cross-check and the mergeBoxExtrasFields fallback instead.
function normalizeBoxTypographyFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const overflowWrapRaw = raw.overflowWrap !== undefined
    ? raw.overflowWrap
    : (raw.overflow_wrap !== undefined
      ? raw.overflow_wrap
      : (raw.wordWrap !== undefined ? raw.wordWrap : raw.word_wrap));
  return {
    fontStyle: normalizeBoxFontStyle(raw.fontStyle !== undefined ? raw.fontStyle : raw.font_style),
    whiteSpace: normalizeBoxKeyword(raw.whiteSpace !== undefined ? raw.whiteSpace : raw.white_space, WHITE_SPACE_KEYWORD_SET),
    wordBreak: normalizeBoxKeyword(raw.wordBreak !== undefined ? raw.wordBreak : raw.word_break, WORD_BREAK_KEYWORD_SET),
    overflowWrap: normalizeBoxKeyword(overflowWrapRaw, OVERFLOW_WRAP_KEYWORD_SET),
  };
}


function parseLineHeightValue(value, fontSize) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (!t || t === 'normal') return 0;
    const px = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/.exec(t);
    if (px) {
      const v = Number(px[1]);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n <= 4 ? n * fontSize : n;
  }
  return 0;
}


function firstDefinedValue(values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}


function normalizeUv(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
    const u0 = Number(raw.u0);
    const v0 = Number(raw.v0);
    const u1 = Number(raw.u1);
    const v1 = Number(raw.v1);
    if ([u0, v0, u1, v1].every(Number.isFinite)) return [u0, v0, u1, v1];
    return null;
  }
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length < 4) return null;
  const out = [];
  for (let i = 0; i < 4; i++) {
    const v = Number(raw[i]);
    if (!Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}


// M992: box-relative border-radius resolution. The packed StyleRecord stores
// radius slots as plain px floats (the air-style resolver resolves `%` against
// the viewport width, so `border-radius: 50%` on a 42px box written into a
// 1000px viewport lands as 500px), while plain resolved styles may still carry
// the raw declaration (`borderRadius: '50%'`, slash-elliptical forms, per-corner
// longhands). Corner radii are CSS-relative to the element's own border box
// (horizontal % of width, vertical % of height).
//
// M1492: corner radii are ELLIPTICAL — each corner keeps its own (rx, ry).
// The item carries `radius: [rxTL, rxTR, rxBR, rxBL]` (horizontal radii, the
// legacy scalar field name so existing circle tests/mirrors stay unchanged)
// and `radiusY: [ryTL, ryTR, ryBR, ryBL]` (vertical radii, omitted when equal
// to `radius` so circular plans stay byte-identical). CSS Backgrounds global
// corner-overlap scaling computes ONE factor f = min(side / adjacent-radius-
// sum) over the four sides (horizontal sums vs width, vertical sums vs
// height) and scales all eight radii by that same f — never min(rx, ry).
function expandRadiusQuad(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 4) return null;
  if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
  if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
  if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
  return tokens.slice();
}


function parseRadiusLengthToken(token, percentBase, lengthCtx) {
  const t = String(token).trim().toLowerCase();
  if (t === '') return null;
  if (t === '0') return 0;
  let len = null;
  try {
    len = parseLength(t);
  } catch (_radiusLengthError) {
    return null;
  }
  if (!len) return null;
  const needsBase = len.unit === '%'
    || (len.unit === 'calc' && typeof len.expression === 'string' && len.expression.includes('%'));
  if (needsBase && !(percentBase > 0)) return null;
  let px = null;
  try {
    px = resolveLength(len, { ...(lengthCtx || {}), percentBase });
  } catch (_radiusResolveError) {
    return null;
  }
  return px !== null && Number.isFinite(px) ? Math.max(0, px) : null;
}


// Returns [[rx, ry] x TL, TR, BR, BL] in px, or null when the raw value is
// absent/malformed (callers then fall back to the numeric radius slots).
function parseBorderRadiusRaw(raw, boxWidth, boxHeight, lengthCtx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    const v = Math.max(0, finiteOr(raw, 0));
    return [[v, v], [v, v], [v, v], [v, v]];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length !== 4) return null;
    const pairs = [];
    for (let i = 0; i < 4; i += 1) {
      const corner = raw[i];
      let pair = null;
      if (Array.isArray(corner) || ArrayBuffer.isView(corner)) {
        if (corner.length === 2) {
          const hx = parseRadiusLengthToken(corner[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(corner[1], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        }
      } else if (typeof corner === 'number') {
        const v = Math.max(0, finiteOr(corner, 0));
        pair = [v, v];
      } else if (typeof corner === 'string') {
        const toks = splitValueTokens(corner.trim());
        if (toks.length === 1) {
          const hx = parseRadiusLengthToken(toks[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(toks[0], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        } else if (toks.length === 2) {
          const hx = parseRadiusLengthToken(toks[0], boxWidth, lengthCtx);
          const vy = parseRadiusLengthToken(toks[1], boxHeight, lengthCtx);
          pair = hx !== null && vy !== null ? [hx, vy] : null;
        }
      }
      if (!pair) return null;
      pairs.push(pair);
    }
    return pairs;
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.corners)) return parseBorderRadiusRaw(raw.corners, boxWidth, boxHeight, lengthCtx);
    return null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (text === '') return null;
  if (text === '0') return [[0, 0], [0, 0], [0, 0], [0, 0]];
  let slashParts = null;
  try {
    slashParts = splitTopLevel(text, '/');
  } catch (_radiusSplitError) {
    return null;
  }
  if (!slashParts || slashParts.length > 2) return null;
  let hTokens = null;
  let vTokens = null;
  try {
    hTokens = expandRadiusQuad(splitValueTokens(slashParts[0].trim()));
    vTokens = expandRadiusQuad(splitValueTokens((slashParts.length === 2 ? slashParts[1] : slashParts[0]).trim()));
  } catch (_radiusTokenError) {
    return null;
  }
  if (!hTokens || !vTokens) return null;
  const pairs = [];
  for (let i = 0; i < 4; i += 1) {
    const hx = parseRadiusLengthToken(hTokens[i], boxWidth, lengthCtx);
    const vy = parseRadiusLengthToken(vTokens[i], boxHeight, lengthCtx);
    if (hx === null || vy === null) return null;
    pairs.push([hx, vy]);
  }
  return pairs;
}


// Raw border-radius declaration carried by a plain style / box-extras record:
// an explicit `radiusRaw`, else a string `borderRadius` / `border-radius` /
// string `radius`, else the four per-corner longhands as `{ corners }`. An
// explicit numeric/array `radius` stays authoritative (returns null) so the
// pre-existing numeric-radius path is untouched.
function radiusRawFromStyleFields(fields) {
  if (!fields || typeof fields !== 'object') return null;
  if (fields.radiusRaw !== undefined && fields.radiusRaw !== null) return fields.radiusRaw;
  if (typeof fields.radius === 'number' || Array.isArray(fields.radius) || ArrayBuffer.isView(fields.radius)) return null;
  if (typeof fields.radius === 'string' && fields.radius.trim() !== '') return fields.radius;
  const shorthand = typeof fields.borderRadius === 'string' ? fields.borderRadius
    : (typeof fields['border-radius'] === 'string' ? fields['border-radius'] : null);
  if (shorthand !== null && shorthand.trim() !== '') return shorthand;
  const corners = [
    fields.borderTopLeftRadius !== undefined ? fields.borderTopLeftRadius : fields['border-top-left-radius'],
    fields.borderTopRightRadius !== undefined ? fields.borderTopRightRadius : fields['border-top-right-radius'],
    fields.borderBottomRightRadius !== undefined ? fields.borderBottomRightRadius : fields['border-bottom-right-radius'],
    fields.borderBottomLeftRadius !== undefined ? fields.borderBottomLeftRadius : fields['border-bottom-left-radius'],
  ];
  if (corners.some((value) => value !== undefined && value !== null)) return { corners };
  return null;
}


function effectiveRadiiPair(pairs, boxWidth, boxHeight) {
  const w = Math.max(0, finiteOr(boxWidth, 0));
  const h = Math.max(0, finiteOr(boxHeight, 0));
  if (!(w > 0) || !(h > 0)) return { radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0] };
  const [tl, tr, br, bl] = pairs;
  let f = 1;
  // CSS global overlap factor: horizontal sides sum horizontal radii against
  // width, vertical sides sum vertical radii against height; one f scales
  // all eight radii uniformly.
  const sides = [
    [tl[0] + tr[0], w],
    [tr[1] + br[1], h],
    [br[0] + bl[0], w],
    [bl[1] + tl[1], h],
  ];
  for (const [sum, side] of sides) {
    if (sum > side) f = Math.min(f, side / sum);
  }
  return {
    radius: pairs.map(([rx]) => Math.max(0, rx * f)),
    radiusY: pairs.map(([, ry]) => Math.max(0, ry * f)),
  };
}


export function sameRadii4(a, b) {
  return Array.isArray(a) && Array.isArray(b)
    && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}


// M1492: full elliptical corner radii for one painted box (horizontal radius
// + vertical radiusY). A raw declaration wins (resolved against this box),
// otherwise the numeric slots get the same global corner-overlap scaling.
export function resolveBoxRadii(style, rect, lengthCtx) {
  if (!style) return { radius: ZERO4.slice(), radiusY: ZERO4.slice() };
  const w = rect ? Math.max(0, finiteOr(rect.w, 0)) : 0;
  const h = rect ? Math.max(0, finiteOr(rect.h, 0)) : 0;
  if (!(w > 0) || !(h > 0)) return { radius: [0, 0, 0, 0], radiusY: [0, 0, 0, 0] };
  const rawPairs = parseBorderRadiusRaw(style.radiusRaw, w, h, lengthCtx);
  if (rawPairs) return effectiveRadiiPair(rawPairs, w, h);
  const base = normalizeRadius(style.radius);
  return effectiveRadiiPair(base.map((v) => [v, v]), w, h);
}


export function resolveStyleBackgroundImage(style, meta, resourceMap, sideTables) {
  if (meta && meta.image && meta.image.available) {
    const url = meta.image.url;
    if (typeof url !== 'string' || url === '') return null;
    const mapped = resolveResource(resourceMap, url);
    if (mapped) return mapped;
    return { resourceId: url, textureRef: 0, page: 0, uvRect: null, src: url };
  }
  return resolveBackgroundImage(style ? style.bgImageResId : null, resourceMap, sideTables);
}


const V2_EASING_KEYWORD_KEYS = new Set([
  'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
]);


// Canonical easing token shared by decoded v2 easing rows and
// shorthand-parsed timingFunction strings: lowercase keywords, whitespace-free
// cubic-bezier numbers, and steps() with the CSS default `end` position
// spelled out (`steps(4)` and `steps(4, end)` compare equal).
function v2EasingCanonicalKey(timingFunction) {
  if (typeof timingFunction !== 'string') return null;
  const token = timingFunction.trim();
  const low = token.toLowerCase();
  if (V2_EASING_KEYWORD_KEYS.has(low)) return low;
  if (low.startsWith('cubic-bezier(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => Number(p.trim()));
    if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
    return `cubic-bezier(${parts.join(',')})`;
  }
  if (low.startsWith('steps(') && low.endsWith(')')) {
    const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => p.trim().toLowerCase());
    if (parts.length < 1 || parts.length > 2) return null;
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) return null;
    const position = parts.length === 2 ? parts[1] : 'end';
    return `steps(${count},${position})`;
  }
  return null;
}


function v2RecordList(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}


function v2AnimationListsAgree(v2List, legacyList) {
  if (v2List.length !== legacyList.length) return false;
  for (let i = 0; i < v2List.length; i += 1) {
    const v2Entry = v2List[i];
    const legacyEntry = legacyList[i];
    if (!v2Entry || !legacyEntry || typeof legacyEntry !== 'object') return false;
    const legacyName = legacyEntry.name === null || legacyEntry.name === undefined ? null : String(legacyEntry.name);
    if ((v2Entry.name === null ? null : String(v2Entry.name)) !== legacyName) return false;
    if (!sameV2Number(v2Entry.duration, Number(legacyEntry.duration === undefined ? 0 : legacyEntry.duration))) return false;
    if (!sameV2Number(v2Entry.delay, Number(legacyEntry.delay === undefined ? 0 : legacyEntry.delay))) return false;
    const v2Timing = v2EasingCanonicalKey(v2Entry.timingFunction);
    const legacyTiming = v2EasingCanonicalKey(legacyEntry.timingFunction === undefined ? 'ease' : legacyEntry.timingFunction);
    if (v2Timing === null || legacyTiming === null || v2Timing !== legacyTiming) return false;
    const legacyIteration = legacyEntry.iterationCount === undefined ? 1 : legacyEntry.iterationCount;
    if (legacyIteration === 'infinite') {
      if (v2Entry.iterationCount !== 'infinite') return false;
    } else if (v2Entry.iterationCount === 'infinite'
      || !sameV2Number(v2Entry.iterationCount, Number(legacyIteration))) return false;
    if (v2Entry.direction !== String(legacyEntry.direction === undefined ? 'normal' : legacyEntry.direction).toLowerCase()) return false;
    if (v2Entry.fillMode !== String(legacyEntry.fillMode === undefined ? 'none' : legacyEntry.fillMode).toLowerCase()) return false;
    if (v2Entry.playState !== String(legacyEntry.playState === undefined ? 'running' : legacyEntry.playState).toLowerCase()) return false;
  }
  return true;
}


function v2TransitionListsAgree(v2List, legacyList) {
  if (v2List.length !== legacyList.length) return false;
  for (let i = 0; i < v2List.length; i += 1) {
    const v2Entry = v2List[i];
    const legacyEntry = legacyList[i];
    if (!v2Entry || !legacyEntry || typeof legacyEntry !== 'object') return false;
    const legacyProperty = legacyEntry.property === undefined ? 'all' : String(legacyEntry.property);
    if (v2Entry.property !== legacyProperty) return false;
    if (!sameV2Number(v2Entry.duration, Number(legacyEntry.duration === undefined ? 0 : legacyEntry.duration))) return false;
    if (!sameV2Number(v2Entry.delay, Number(legacyEntry.delay === undefined ? 0 : legacyEntry.delay))) return false;
    const v2Timing = v2EasingCanonicalKey(v2Entry.timingFunction);
    const legacyTiming = v2EasingCanonicalKey(legacyEntry.timingFunction === undefined ? 'ease' : legacyEntry.timingFunction);
    if (v2Timing === null || legacyTiming === null || v2Timing !== legacyTiming) return false;
  }
  return true;
}


const V2_PAINT_F32_CHECKS = Object.freeze([
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, STYLE_U32.BG_COLOR_R],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G, STYLE_U32.BG_COLOR_G],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B, STYLE_U32.BG_COLOR_B],
  [STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A, STYLE_U32.BG_COLOR_A],
  [STYLE_V2_PAINT_WORD.COLOR_R, STYLE_U32.COLOR_R],
  [STYLE_V2_PAINT_WORD.COLOR_G, STYLE_U32.COLOR_G],
  [STYLE_V2_PAINT_WORD.COLOR_B, STYLE_U32.COLOR_B],
  [STYLE_V2_PAINT_WORD.COLOR_A, STYLE_U32.COLOR_A],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_R, STYLE_U32.BORDER_COLOR_R],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_G, STYLE_U32.BORDER_COLOR_G],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_B, STYLE_U32.BORDER_COLOR_B],
  [STYLE_V2_PAINT_WORD.BORDER_COLOR_A, STYLE_U32.BORDER_COLOR_A],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, STYLE_U32.RADIUS_TL],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, STYLE_U32.RADIUS_TR],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, STYLE_U32.RADIUS_BR],
  [STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, STYLE_U32.RADIUS_BL],
  [STYLE_V2_PAINT_WORD.LETTER_SPACING, STYLE_U32.LETTER_SPACING],
  [STYLE_V2_PAINT_WORD.FONT_WEIGHT, STYLE_U32.FONT_WEIGHT],
]);


const V2_PX_LENGTH_CHECKS = Object.freeze([
  [STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, STYLE_U32.BT],
  [STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, STYLE_U32.BR],
  [STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, STYLE_U32.BB],
  [STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, STYLE_U32.BL],
  [STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE, STYLE_U32.PT],
  [STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE, STYLE_U32.PR],
  [STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE, STYLE_U32.PB],
  [STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE, STYLE_U32.PL],
]);


function sameV2Number(a, b) {
  if (Number.isFinite(a) && Number.isFinite(b)) return a === b || (a === 0 && b === 0);
  return Number.isNaN(a) && Number.isNaN(b);
}


function v2ScalarWordValue(words, kindWord, valueWord) {
  if ((words[kindWord] >>> 0) !== STYLE_V2_KIND.scalar.value) return NaN;
  return readV2F32(words, valueWord);
}


function v2ColorKey(color) {
  const arr = normalizeColor4(color, null);
  if (!arr) return null;
  return arr.map((channel) => Math.round(channel * 1e6) / 1e6).join(',');
}


function v2SameColor(a, b) {
  const ka = v2ColorKey(a);
  const kb = v2ColorKey(b);
  return ka !== null && kb !== null && ka === kb;
}


function v2NullableColorsAgree(a, b) {
  const na = a === null || a === undefined ? null : normalizeColor4(a, null);
  const nb = b === null || b === undefined ? null : normalizeColor4(b, null);
  if (na === null || nb === null) return na === nb;
  return v2SameColor(na, nb);
}


function v2TextStrokesAgree(a, b) {
  const na = a || null;
  const nb = b || null;
  if (na === null || nb === null) return na === nb;
  return v2NumberClose(Number(na.width), Number(nb.width)) && v2SameColor(na.color, nb.color);
}


function v2KeywordListsAgree(a, b) {
  const na = Array.isArray(a) ? a.slice().sort() : null;
  const nb = Array.isArray(b) ? b.slice().sort() : null;
  if (na === null || nb === null) return na === nb;
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) return false;
  }
  return true;
}


function v2ShadowLayersMatch(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    if (!va || !vb || typeof va !== 'object' || typeof vb !== 'object') return false;
    const ax = va.offsetX !== undefined ? va.offsetX : va.x;
    const ay = va.offsetY !== undefined ? va.offsetY : va.y;
    const bx = vb.offsetX !== undefined ? vb.offsetX : vb.x;
    const by = vb.offsetY !== undefined ? vb.offsetY : vb.y;
    if (!v2NumberClose(Number(ax), Number(bx))) return false;
    if (!v2NumberClose(Number(ay), Number(by))) return false;
    if (!v2NumberClose(Number(va.blur), Number(vb.blur))) return false;
    if (!v2NumberClose(Number(va.spread), Number(vb.spread))) return false;
    if ((va.inset === true) !== (vb.inset === true)) return false;
    if (!v2SameColor(va.color, vb.color)) return false;
  }
  return true;
}


function v2GradientCanonicalKey(gradient) {
  if (!gradient || typeof gradient !== 'object') return null;
  const type = gradient.type;
  if (type !== 'linear' && type !== 'radial') return null;
  const repeating = gradient.repeating === true ? 1 : 0;
  let angleKey = 'x';
  if (type === 'linear') {
    const angle = gradient.angle === null || gradient.angle === undefined ? null : Number(gradient.angle);
    if (angle !== null && !Number.isFinite(angle)) return null;
    angleKey = angle === null ? 'x' : String(angle);
  } else {
    const descriptor = gradient.descriptor === null || gradient.descriptor === undefined ? null : String(gradient.descriptor);
    if (descriptor !== null) return null;
  }
  if (!Array.isArray(gradient.stops) || gradient.stops.length === 0) return null;
  const stops = [];
  for (const stop of gradient.stops) {
    if (!stop || typeof stop !== 'object') return null;
    const color = v2ColorKey(stop.color);
    if (color === null) return null;
    const position = stop.position === null || stop.position === undefined ? null : Number(stop.position);
    if (position !== null && !Number.isFinite(position)) return null;
    let lengthKey = '';
    if (stop.length && typeof stop.length === 'object') {
      const value = Number(stop.length.value);
      const unit = stop.length.unit;
      if (!Number.isFinite(value) || typeof unit !== 'string') return null;
      lengthKey = `L${value}|${unit}`;
    }
    stops.push(`${color}@${position === null ? 'x' : position}#${lengthKey}`);
  }
  return `${type}|${repeating}|${angleKey}|${stops.join(';')}`;
}


function v2GradientsAgree(a, b) {
  const ka = v2GradientCanonicalKey(a);
  const kb = v2GradientCanonicalKey(b);
  return ka !== null && kb !== null && ka === kb;
}


function v2BackgroundLayersAgree(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const la = a[i];
    const lb = b[i];
    if (!la || !lb || typeof la !== 'object' || typeof lb !== 'object') return false;
    if (la.type !== lb.type) return false;
    if (la.type === 'url') {
      if (la.url !== lb.url) return false;
    } else if (la.type === 'gradient') {
      if (!v2GradientsAgree(la.gradient, lb.gradient)) return false;
    } else return false;
  }
  return true;
}


function v2TransformsAgree(a, b) {
  const ca = v2TransformCanonical(a);
  const cb = v2TransformCanonical(b);
  if (!ca || !cb) return false;
  for (let i = 0; i < 6; i += 1) {
    if (!v2NumberClose(ca.matrix[i], cb.matrix[i])) return false;
  }
  for (let i = 0; i < 2; i += 1) {
    if (!v2NumberClose(ca.pctW[i], cb.pctW[i])) return false;
    if (!v2NumberClose(ca.pctH[i], cb.pctH[i])) return false;
  }
  return true;
}


function v2OriginsAgree(a, b) {
  const na = a === undefined || a === null ? null : normalizeTransformOriginRecord(a);
  const nb = b === undefined || b === null ? null : normalizeTransformOriginRecord(b);
  if (na === null || nb === null) return na === nb;
  const az = na.z === undefined ? null : na.z;
  const bz = nb.z === undefined ? null : nb.z;
  return String(na.x) === String(nb.x) && String(na.y) === String(nb.y) && az === bz;
}


function v2FilterChainKey(chain) {
  if (!Array.isArray(chain)) return null;
  const parts = [];
  for (const step of chain) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
    const type = typeof step.type === 'string' ? step.type : null;
    if (type === null) return null;
    if (type === 'url') {
      if (typeof step.url !== 'string') return null;
      parts.push(`url:${step.url}`);
      continue;
    }
    if (type === 'drop-shadow') {
      const ox = Number(step.offsetX);
      const oy = Number(step.offsetY);
      const blur = Number(step.blur);
      if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(blur)) return null;
      const color = v2ColorKey(step.color);
      if (color === null) return null;
      parts.push(`ds:${ox}:${oy}:${blur}:${color}`);
      continue;
    }
    const value = Number(step.value);
    if (!Number.isFinite(value)) return null;
    parts.push(`${type}:${value}`);
  }
  return parts.join('|');
}


function v2NormalizePositionText(value) {
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}


// A `node.styleRecordV2` stamp is written by whichever StyleResolver last
// resolved that node object. Another resolver touching the same node (for
// example an external `layoutOptions.getPseudoStyle` resolver computing an
// unrelated element entry) can leave the stamp pointing at a foreign record
// while `styleOf(node)` still serves the intended v1 record. Refuse words
// that disagree with the record they are paired with and take the legacy path.
// Agreement covers every record-representable field: paint/font f32 words,
// border/padding widths, scalar/line-height/z-index kinds, enum words
// (display/overflow/text-align/white-space/border-style/visibility/
// text-transform), and the side-row payloads that have a 1:1 legacy
// counterpart — the record handle side tables (shadows/transform/gradient/
// image url/font-family) and the box-extras record/duplicate fields
// (text stroke/fill/variant, filter/backdrop chains, transform origin,
// object-fit/position, background-layer list and its single-layer handles,
// animation/transition entries vs the extras animation/transition shorthand
// strings). Animation/transition entries are split by entryKind: a row
// carrying entries of a kind whose extras shorthand is absent/empty, or whose
// decoded entries disagree with the parsed shorthand, rejects the stamp. When
// the extras record itself is absent (v2-only inputs), the animations row is
// trusted as the sole source, like every other side row.
// Schema rev 1, rev 2 and rev 3 records (M112/M141/M369/M429/M441/M447) are
// accepted after fail-closed validation: rev1 reserved words 126..127 must be
// zero, rev2/rev3 validate the words 126/127 extras payload (rev3 adds word
// 126 bit 20 background-clip:text; and bounds word 127 against the gradients
// table), enum/unit ranges and verticalAlign unit/value bits are
// checked by decodeStyleRecordV2Strict, transformPctFlags must match the
// transforms side row (when present), and non-zero displayOverride /
// textOverflow words must not contradict the legacy display slot / extras
// text-overflow (resolved through textOverflowFromStyleFields, the same
// parser the consumer uses, so `!important` / cssText / object extras shapes
// agree with it). Rev 0 records keep words 120..127 zero. Any failure rejects
// the v2 ctx and the caller falls back to the legacy record.

function v2WordsConsistentWithRecord(words, record, sideTables, extras, tables) {
  try {
    if (words.length !== STYLE_RECORD_V2_STRIDE_WORDS) return false;
    const schemaRev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
    if (schemaRev === 0) {
      for (const word of STYLE_V2_REV0_RESERVED_WORDS) {
        if ((words[word] >>> 0) !== 0) return false;
      }
    } else if (schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V1
      || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2
      || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3) {
      let expectedTransformPctFlags = null;
      if (tables && typeof tables === 'object' && Array.isArray(tables.transforms)) {
        const transformRef = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
        expectedTransformPctFlags = transformRef === 0
          ? 0
          : v2Rev1TransformPctFlagsFromRow(tables.transforms[transformRef - 1]);
      }
      const decodeOptions = {};
      if (expectedTransformPctFlags !== null) decodeOptions.expectedTransformPctFlags = expectedTransformPctFlags;
      if ((schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2 || schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3)
        && tables && typeof tables === 'object' && Array.isArray(tables.gradients)) {
        decodeOptions.gradientRegistrySize = tables.gradients.length;
      }
      const rev1 = decodeStyleRecordV2Strict(
        words,
        Object.keys(decodeOptions).length > 0 ? decodeOptions : undefined,
      );
      if (rev1.displayOverride !== 0) {
        const legacyDisplayName = LEGACY_DISPLAY_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.DISPLAY) >>> 0);
        if (legacyDisplayName !== undefined) {
          const expectedDisplayOverride = STYLE_V2_REV1_DISPLAY_OVERRIDE[legacyDisplayName];
          if (expectedDisplayOverride !== undefined && rev1.displayOverride !== expectedDisplayOverride) return false;
        }
      }
      if (rev1.textOverflow !== 0 && extras && typeof extras === 'object' && !Array.isArray(extras)) {
        // Mirror the consumer: resolve the legacy text-overflow keyword with the
        // same parser textOverflowFromStyleFields uses (bare keyword with
        // !important, cssText declaration, or object shape); only an unresolvable
        // extras value (null) skips the cross-check.
        const expectedKeyword = textOverflowFromStyleFields(extras);
        if (expectedKeyword !== null) {
          const expectedTextOverflow = expectedKeyword === 'clip'
            ? STYLE_V2_REV1_TEXT_OVERFLOW.clip
            : STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis;
          if (rev1.textOverflow !== expectedTextOverflow) return false;
        }
      }
    } else {
      return false;
    }
    for (const [v2Word, legacySlot] of V2_PAINT_F32_CHECKS) {
      if (!sameV2Number(readV2F32(words, v2Word), readStyleF32(record, legacySlot))) return false;
    }
    if ((words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0) !== STYLE_V2_KIND.lineHeight.px
      || !sameV2Number(readV2F32(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE), readStyleF32(record, STYLE_U32.LINE_HEIGHT))) return false;
    if (!sameV2Number(v2ScalarWordValue(words, STYLE_V2_WORD.FONT_SIZE_KIND, STYLE_V2_WORD.FONT_SIZE_VALUE), readStyleF32(record, STYLE_U32.FONT_SIZE))) return false;
    if (!sameV2Number(v2ScalarWordValue(words, STYLE_V2_WORD.OPACITY_KIND, STYLE_V2_WORD.OPACITY_VALUE), readStyleF32(record, STYLE_U32.OPACITY))) return false;
    // M479: the v2 z-index kind is auto for unset/auto declarations (legacy
    // Z_INDEX slot 0) and integer only for explicit integer declarations.
    const zKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
    const zValue = words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
    const legacyZ = readStyleI32(record, STYLE_U32.Z_INDEX);
    if (!((zKind === STYLE_V2_KIND.zIndex.integer && zValue === legacyZ)
      || ((zKind === STYLE_V2_KIND.zIndex.auto || zKind === 0) && zValue === 0 && legacyZ === 0))) return false;
    if ((words[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0) !== readStyleU32(record, STYLE_U32.BORDER_STYLE)) return false;
    if ((words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0) !== readStyleU32(record, STYLE_U32.VISIBILITY)) return false;
    if ((words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0) !== readStyleU32(record, STYLE_U32.TEXT_TRANSFORM)) return false;
    for (const [unitWord, valueWord, legacySlot] of V2_PX_LENGTH_CHECKS) {
      if ((words[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return false;
      if (!sameV2Number(readV2F32(words, valueWord), readStyleF32(record, legacySlot))) return false;
    }
    // Enum words consumed by normalizeStyleRecord without a legacy f32 slot
    // compare: map both sides to keyword names and require agreement.
    const legacyDisplay = readStyleU32(record, STYLE_U32.DISPLAY) >>> 0;
    const legacyDisplayName = LEGACY_DISPLAY_NAME_BY_CODE.get(legacyDisplay);
    if (legacyDisplayName !== undefined) {
      const v2DisplayName = V2_DISPLAY_NAME.get(words[STYLE_V2_WORD.DISPLAY] >>> 0);
      const expectedDisplay = legacyDisplay < DISPLAY.TABLE
        ? legacyDisplayName
        : (V2_DISPLAY_KEYWORD_SET.has(legacyDisplayName) ? legacyDisplayName : 'block');
      if (v2DisplayName !== expectedDisplay) return false;
    }
    const legacyOverflowXName = LEGACY_OVERFLOW_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.OVERFLOW_X) >>> 0);
    if (legacyOverflowXName !== undefined
      && V2_OVERFLOW_NAME.get(words[STYLE_V2_WORD.OVERFLOW_X] >>> 0) !== legacyOverflowXName) return false;
    const legacyOverflowYName = LEGACY_OVERFLOW_NAME_BY_CODE.get(readStyleU32(record, STYLE_U32.OVERFLOW_Y) >>> 0);
    if (legacyOverflowYName !== undefined
      && V2_OVERFLOW_NAME.get(words[STYLE_V2_WORD.OVERFLOW_Y] >>> 0) !== legacyOverflowYName) return false;
    const legacyTextAlign = enumKeyName(readStyleU32(record, STYLE_U32.TEXT_ALIGN), TEXT_ALIGN, 'left');
    const v2TextAlign = V2_TEXT_ALIGN_NAME.get(words[STYLE_V2_WORD.TEXT_ALIGN] >>> 0);
    if (v2TextAlign !== undefined && LEGACY_TEXT_ALIGN_CODE_BY_NAME[v2TextAlign] !== undefined
      && v2TextAlign !== legacyTextAlign) return false;
    const legacyWhiteSpace = enumKeyName(readStyleU32(record, STYLE_U32.WHITE_SPACE), WHITE_SPACE, 'normal');
    const v2WhiteSpace = V2_WHITE_SPACE_NAME.get(words[STYLE_V2_WORD.WHITE_SPACE] >>> 0);
    if (v2WhiteSpace !== undefined && LEGACY_WHITE_SPACE_CODE_BY_NAME[v2WhiteSpace] !== undefined
      && v2WhiteSpace !== legacyWhiteSpace) return false;

    const extraBox = extras && typeof extras === 'object' && !Array.isArray(extras)
      ? normalizeBoxExtras(extras)
      : null;
    const extraTypography = extras && typeof extras === 'object' && !Array.isArray(extras)
      ? normalizeBoxTypographyFields(extras)
      : null;

    // shadows (word 109): presence + grouped layer payload vs AUX_SHADOW_REF.
    const shadowRefLegacy = readStyleU32(record, STYLE_U32.AUX_SHADOW_REF);
    const shadowWord = words[SIDE_TABLE_REF_WORD.shadows] >>> 0;
    if ((shadowRefLegacy === AUX_NONE) !== (shadowWord === 0)) return false;
    if (tables && shadowWord !== 0) {
      const shadowsState = v2RowState({ words, tables }, 'shadows');
      if (shadowsState && shadowsState.available && shadowsState.row) {
        const split = v2ShadowLayerSplit(shadowsState.row);
        if (sideTables) {
          const legacyShadows = shadowRefLegacy !== AUX_NONE
            ? resolveSideRef(sideTables, 'shadow', shadowRefLegacy)
            : null;
          if (legacyShadows && typeof legacyShadows === 'object' && !Array.isArray(legacyShadows)) {
            const legacyBox = Array.isArray(legacyShadows.boxShadow) ? legacyShadows.boxShadow : [];
            const legacyText = Array.isArray(legacyShadows.textShadow) ? legacyShadows.textShadow : [];
            if (!v2ShadowLayersMatch(split.box, legacyBox) || !v2ShadowLayersMatch(split.text, legacyText)) return false;
          }
        }
        if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
          if (extras.boxShadow !== undefined) {
            const legacyBox = Array.isArray(extras.boxShadow) ? extras.boxShadow : [];
            if (!v2ShadowLayersMatch(split.box, legacyBox)) return false;
          }
          if (extras.textShadow !== undefined || extras.text_shadows !== undefined) {
            const rawText = extras.textShadow !== undefined ? extras.textShadow : extras.text_shadows;
            const legacyText = Array.isArray(rawText) ? rawText : [];
            if (!v2ShadowLayersMatch(split.text, legacyText)) return false;
          }
        }
      }
    }

    // clipShapes (word 111): decoded symbolic clip-path vs extras clipPath.
    const clipShapeWord = words[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
    if (tables && clipShapeWord !== 0) {
      const clipState = v2RowState({ words, tables }, 'clipShapes');
      if (!clipState || !clipState.available || !clipState.row) return false;
      const v2Clip = clipPathFromV2Row(clipState.row);
      if (v2Clip === undefined) return false;
      if (extraBox && !v2ClipPathsAgree(v2Clip, extraBox.clipPath)) return false;
    }

    // gradients (word 108): presence + reconstructed gradient vs GRAD_REF.
    const gradRefLegacy = readStyleU32(record, STYLE_U32.GRAD_REF);
    const gradWord = words[SIDE_TABLE_REF_WORD.gradients] >>> 0;
    if ((gradRefLegacy === AUX_NONE) !== (gradWord === 0)) return false;
    if (tables && gradWord !== 0 && sideTables) {
      const gradientsState = v2RowState({ words, tables }, 'gradients');
      if (gradientsState && gradientsState.available && gradientsState.row) {
        const v2Raw = legacyGradientFromV2Row(gradientsState.row);
        if (v2Raw !== undefined) {
          const legacyRaw = gradRefLegacy !== AUX_NONE ? resolveSideRef(sideTables, 'gradient', gradRefLegacy) : null;
          if (!legacyRaw || !v2GradientsAgree(v2Raw, legacyRaw)) return false;
        }
      }
    }

    // transforms (word 110): matrix/percentage payload vs TRANSFORM_REF and
    // transform-origin vs the extras record.
    const transformHandle = readStyleU32(record, STYLE_U32.TRANSFORM_REF);
    const transformWord = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
    if (transformHandle !== AUX_NONE && transformWord === 0) return false;
    if (tables && transformWord !== 0) {
      const transformsState = v2RowState({ words, tables }, 'transforms');
      if (transformsState && transformsState.available && transformsState.row) {
        const transformRow = transformsState.row;
        const v2Record = v2TransformRecordFromRow(transformRow);
        const v2Origin = v2TransformOriginFromRow(transformRow);
        if (sideTables) {
          if (transformHandle !== AUX_NONE) {
            const legacyTransform = resolveSideRef(sideTables, 'transform', transformHandle);
            if (!legacyTransform || v2Record === undefined || !v2TransformsAgree(v2Record, legacyTransform)) return false;
          } else if (v2Record !== undefined && !v2TransformIsIdentity(v2Record)) {
            return false;
          }
        }
        if (extraBox && v2Origin !== undefined) {
          const legacyOrigin = extraBox.transformOrigin === null ? null : extraBox.transformOrigin;
          if (v2Origin === null) {
            if (legacyOrigin !== null) return false;
          } else if (!v2OriginsAgree(v2Origin, legacyOrigin)) return false;
        }
      }
    }

    // images (word 119): resource url vs BG_IMAGE_RES_ID and object-fit /
    // object-position vs extras. M184: a present row must decode (or the stamp
    // is rejected) and its fields must agree with the extras record; extras are
    // only a fallback for an absent (word 0) or undecodable row.
    const imageHandle = readStyleU32(record, STYLE_U32.BG_IMAGE_RES_ID);
    const imageWord = words[SIDE_TABLE_REF_WORD.images] >>> 0;
    if (tables && imageWord !== 0) {
      const imagesState = v2RowState({ words, tables }, 'images');
      if (!imagesState || !imagesState.available || !imagesState.row) return false;
      const imageRow = imagesState.row;
      const decodedImage = v2ImagesRowDecoded(imageRow);
      if (decodedImage === null) return false;
      const resourceId = imageRow.resourceId !== undefined ? (imageRow.resourceId >>> 0) : 0;
      const v2Url = resourceId === 0 ? null : v2InternerValue(tables, 'resources', resourceId);
      if (sideTables) {
        const legacyUrl = imageHandle !== AUX_NONE ? resolveSideRef(sideTables, 'image', imageHandle) : null;
        const expectedUrl = typeof legacyUrl === 'string' && legacyUrl !== '' ? legacyUrl : null;
        if (resourceId === 0) {
          if (expectedUrl !== null) return false;
        } else if (typeof v2Url === 'string' && v2Url !== '' && v2Url !== expectedUrl) {
          return false;
        }
      }
      if (extraBox) {
        if (extraBox.objectFit !== null) {
          if (decodedImage.fit === null) {
            if (extraBox.objectFit !== DEFAULT_OBJECT_FIT) return false;
          } else if (decodedImage.fit !== extraBox.objectFit) return false;
        }
        if (typeof extraBox.objectPosition === 'string' && extraBox.objectPosition !== '') {
          const legacyPosition = v2NormalizePositionText(extraBox.objectPosition);
          const v2Position = decodedImage.position === null
            ? null
            : v2NormalizePositionText(decodedImage.position);
          if (v2Position === null) {
            if (legacyPosition !== v2NormalizePositionText(DEFAULT_OBJECT_POSITION)) return false;
          } else if (v2Position !== legacyPosition) return false;
        }
      }
    }

    // textExtras (word 117): font family interner id vs FONT_FAMILY_STR_ID,
    // stroke/fill/variant and the typography keywords vs extras. M184: a
    // present row must decode and agree with the extras record; extras are
    // only a fallback for an absent (word 0) or undecodable row.
    const textExtrasWord = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    if (tables && textExtrasWord !== 0) {
      const textState = v2RowState({ words, tables }, 'textExtras');
      if (!textState || !textState.available || !textState.row) return false;
      const textRow = textState.row;
      const decodedText = v2TextExtrasRowDecoded(textRow);
      if (decodedText === null) return false;
      if (sideTables) {
        const fontHandle = readStyleU32(record, STYLE_U32.FONT_FAMILY_STR_ID);
        const legacyFamilyRaw = fontHandle !== AUX_NONE ? lookupFontFamilyValue(sideTables, fontHandle) : undefined;
        const expectedFamily = typeof legacyFamilyRaw === 'string' && legacyFamilyRaw !== '' ? legacyFamilyRaw : null;
        const familyId = textRow.fontFamilyId !== undefined ? (textRow.fontFamilyId >>> 0) : 0;
        if (familyId === 0) {
          if (expectedFamily !== null) return false;
        } else {
          const v2Family = v2InternerValue(tables, 'fontFamilies', familyId);
          if (typeof v2Family === 'string' && v2Family !== '' && v2Family !== expectedFamily) return false;
        }
      }
      if (extraBox) {
        if (!v2TextStrokesAgree(decodedText.textStroke, extraBox.textStroke)) return false;
        if (!v2NullableColorsAgree(decodedText.textFillColor, extraBox.textFillColor)) return false;
        if (!v2KeywordListsAgree(decodedText.fontVariantNumeric, meaningfulFontVariantNumeric(extraBox.fontVariantNumeric))) return false;
        if (extraTypography && typeof extraTypography.fontStyle === 'string' && extraTypography.fontStyle !== '') {
          const expected = decodedText.fontStyle !== null ? decodedText.fontStyle : 'normal';
          if (extraTypography.fontStyle !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.whiteSpace === 'string' && extraTypography.whiteSpace !== '') {
          const expected = decodedText.whiteSpace !== null ? decodedText.whiteSpace : 'normal';
          if (extraTypography.whiteSpace !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.wordBreak === 'string' && extraTypography.wordBreak !== '') {
          const expected = decodedText.wordBreak !== null ? decodedText.wordBreak : 'normal';
          if (extraTypography.wordBreak !== expected) return false;
        }
        if (extraTypography && typeof extraTypography.overflowWrap === 'string' && extraTypography.overflowWrap !== '') {
          const expected = decodedText.overflowWrap !== null ? decodedText.overflowWrap : 'normal';
          if (extraTypography.overflowWrap !== expected) return false;
        }
      }
    }

    // filters (word 112) / backdropFilters (word 113): chain payload vs the
    // normalized extras chains.
    const filtersWord = words[SIDE_TABLE_REF_WORD.filters] >>> 0;
    if (tables && filtersWord !== 0 && extraBox) {
      const filtersState = v2RowState({ words, tables }, 'filters');
      if (filtersState && filtersState.available && filtersState.row) {
        const v2Chain = v2FilterChainFromRow(filtersState.row, tables);
        if (v2Chain !== null) {
          const v2Key = v2FilterChainKey(v2Chain);
          const legacyKey = v2FilterChainKey(extraBox.filter);
          if (v2Key === null || legacyKey === null || v2Key !== legacyKey) return false;
        }
      }
    }
    const backdropFiltersWord = words[SIDE_TABLE_REF_WORD.backdropFilters] >>> 0;
    if (tables && backdropFiltersWord !== 0 && extraBox) {
      const backdropState = v2RowState({ words, tables }, 'backdropFilters');
      if (backdropState && backdropState.available && backdropState.row) {
        const v2Chain = v2FilterChainFromRow(backdropState.row, tables);
        if (v2Chain !== null) {
          const v2Key = v2FilterChainKey(v2Chain);
          const legacyKey = v2FilterChainKey(extraBox.backdropFilter);
          if (v2Key === null || legacyKey === null || v2Key !== legacyKey) return false;
        }
      }
    }

    // backgroundLayers (word 114): reconstructed layer list vs extras and,
    // for single-layer lists, the single GRAD_REF / BG_IMAGE_RES_ID handle.
    const backgroundLayersWord = words[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0;
    if (tables && backgroundLayersWord !== 0) {
      const layersState = v2RowState({ words, tables }, 'backgroundLayers');
      if (layersState && layersState.available && layersState.row) {
        const v2Layers = legacyBackgroundLayersFromV2Row(layersState.row, tables);
        if (Array.isArray(v2Layers)) {
          if (extraBox && Array.isArray(extraBox.backgroundLayers)
            && !v2BackgroundLayersAgree(v2Layers, extraBox.backgroundLayers)) return false;
          if (sideTables && v2Layers.length === 1) {
            const layer = v2Layers[0];
            if (layer.type === 'url') {
              const legacyUrl = imageHandle !== AUX_NONE ? resolveSideRef(sideTables, 'image', imageHandle) : null;
              if (typeof legacyUrl !== 'string' || legacyUrl !== layer.url) return false;
            } else if (layer.type === 'gradient' && gradWord !== 0) {
              const legacyRaw = resolveSideRef(sideTables, 'gradient', gradRefLegacy);
              if (!legacyRaw || !v2GradientsAgree(layer.gradient, legacyRaw)) return false;
            }
          }
        }
      }
    }

    // animations (word 116): decoded animation/transition entries vs the
    // extras animation/transition shorthand strings (both serialize the same
    // structured resolver records). A row carrying entries of a kind whose
    // legacy shorthand is absent/empty conflicts, as does any field mismatch.
    const animationsWord = words[SIDE_TABLE_REF_WORD.animations] >>> 0;
    if (tables && animationsWord !== 0 && extraBox) {
      const animationsState = v2RowState({ words, tables }, 'animations');
      if (animationsState && animationsState.available && animationsState.row) {
        const v2Animation = v2AnimationStyleFromRow(animationsState.row, tables);
        if (!v2Animation) return false;
        const legacyAnimationText = typeof extraBox.animation === 'string' && extraBox.animation.trim() !== ''
          ? extraBox.animation
          : null;
        if (legacyAnimationText === null) {
          if (v2Animation.animations.length > 0) return false;
        } else {
          const legacyAnimation = parseAnimationShorthand(legacyAnimationText);
          if (legacyAnimation === null
            || !v2AnimationListsAgree(v2Animation.animations, v2RecordList(legacyAnimation))) return false;
        }
        const legacyTransitionText = typeof extraBox.transition === 'string' && extraBox.transition.trim() !== ''
          ? extraBox.transition
          : null;
        if (legacyTransitionText === null) {
          if (v2Animation.transitions.length > 0) return false;
        } else {
          const legacyTransition = parseTransitionShorthand(legacyTransitionText);
          if (legacyTransition === null
            || !v2TransitionListsAgree(v2Animation.transitions, v2RecordList(legacyTransition))) return false;
        }
      }
    }
    return true;
  } catch (_v2ConsistencyError) {
    return false;
  }
}


function refValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value === AUX_NONE)) return null;
  return value;
}


export function defaultNormalizedStyle() {
  return {
    bgColor: [0, 0, 0, 0],
    color: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidths: [0, 0, 0, 0],
    borderWidth: 0,
    borderStyle: BORDER_STYLE.NONE,
    radius: [0, 0, 0, 0],
    radiusRaw: null,
    opacity: 1,
    // M1474: CSS blend/isolation group fields (normal/auto defaults keep
    // legacy plans group-free).
    mixBlendMode: 'normal',
    isolation: 'auto',
    zIndex: 0,
    display: DISPLAY.BLOCK,
    visibility: VISIBILITY.VISIBLE,
    visibilityExplicit: false,
    overflowX: OVERFLOW.VISIBLE,
    overflowY: OVERFLOW.VISIBLE,
    transform: null,
    transformRef: null,
    shadowRef: null,
    // M700: static text-shadow layers (empty = none). The packed style
    // record has no text-shadow slot, so record normalization fills this
    // from explicit style/extras fields when present.
    textShadowRef: [],
    gradRef: null,
    backgroundLayers: null,
    textGradient: null,
    bgImageResId: null,
    objectFit: null,
    objectPosition: null,
    backdropBlur: 0,
    flags: 0,
    fontSize: 16,
    letterSpacing: 0,
    fontFamilyStrId: null,
    lineHeight: 0,
    fontWeight: 400,
    fontStyle: 'normal',
    fontFamily: null,
    fontFamilyList: null,
    fontFamilyCss: null,
    clipPath: null,
    resolvedClipPath: null,
    clipBox: null,
    filter: [],
    backdropFilter: [],
    fontVariantNumeric: null,
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: null,
    textStroke: null,
    // M850: text-overflow keyword ('clip' | 'ellipsis' | null) + text-decoration record
    // ({ lines, style, color, thickness, offset } | null); both arrive via plain style /
    // box-extras fields (the 80-word StyleRecord has no slot for either).
    textOverflow: null,
    textDecoration: null,
    // M871: `::selection` declaration ({ backgroundColor, color } | null); null =
    // no declared selection style — selected glyphs then still paint the
    // platform default highlight (see DEFAULT_SELECTION_STYLE).
    selectionStyle: null,
    // M712: transform-origin token (resolver `{x, y, z}` or pixel/array form); null = absent, items
    // then pack with the legacy zero origin slots.
    transformOrigin: null,
    paddingWidths: [0, 0, 0, 0],
    whiteSpace: 'normal',
    wordBreak: 'normal',
    overflowWrap: 'normal',
    textAlign: 'left',
    textTransform: 'none',
  };
}


function normalizeStyleRecord(record, sideTables, extras, v2) {
  const f = (i) => readStyleF32(record, i);
  const u = (i) => readStyleU32(record, i);
  const i32 = (i) => readStyleI32(record, i);
  let v2ctx = normalizeStyleV2Context(v2);
  if (v2ctx && !v2WordsConsistentWithRecord(v2ctx.words, record, sideTables, extras, v2ctx.tables)) v2ctx = null;
  const vw = v2ctx ? v2ctx.words : null;
  const vt = v2ctx ? v2ctx.tables : null;
  const v2OwnsRows = Boolean(v2ctx && vt);
  // M172: each v2 row owns its style field only when the row is present and
  // decodes; an absent (word 0) or undecodable row keeps the legacy
  // BoxExtras/extras/provider fallback that assembly recovery relies on.
  const clipRowState = v2RowState(v2ctx, 'clipShapes');
  const filtersRowState = v2RowState(v2ctx, 'filters');
  const backdropFiltersRowState = v2RowState(v2ctx, 'backdropFilters');
  const shadowState = v2RowState(v2ctx, 'shadows');
  const transformsState = v2RowState(v2ctx, 'transforms');
  const backgroundLayersState = v2RowState(v2ctx, 'backgroundLayers');
  const animationsState = v2RowState(v2ctx, 'animations');
  // M184: images (word 119) and textExtras (word 117) rows own their fields
  // when present and decodable; an absent (word 0) or undecodable row keeps
  // the legacy BoxExtras/extras fallback.
  const imagesState = v2RowState(v2ctx, 'images');
  const v2ImagesRow = imagesState && imagesState.available ? imagesState.row : null;
  const v2ImagesDecoded = v2ImagesRow !== null ? v2ImagesRowDecoded(v2ImagesRow) : null;
  const v2ImagesOwned = Boolean(v2OwnsRows && v2ImagesRow !== null && v2ImagesDecoded !== null);
  const textExtrasState = v2RowState(v2ctx, 'textExtras');
  const textExtrasAvailable = Boolean(textExtrasState && textExtrasState.available);
  const textExtrasRow = textExtrasAvailable ? textExtrasState.row : null;
  const v2TextExtrasDecoded = textExtrasRow !== null ? v2TextExtrasRowDecoded(textExtrasRow) : null;
  const v2TextExtrasOwned = Boolean(v2OwnsRows && textExtrasRow !== null && v2TextExtrasDecoded !== null);
  const v2DecodedClip = v2OwnsRows && clipRowState && clipRowState.available && clipRowState.row
    ? clipPathFromV2Row(clipRowState.row)
    : undefined;
  const v2ClipOwned = v2DecodedClip !== undefined && v2DecodedClip !== null;
  const v2FilterChain = v2OwnsRows && filtersRowState && filtersRowState.available && filtersRowState.row
    ? v2FilterChainFromRow(filtersRowState.row, vt)
    : null;
  const v2BackdropFilterChain = v2OwnsRows && backdropFiltersRowState && backdropFiltersRowState.available && backdropFiltersRowState.row
    ? v2FilterChainFromRow(backdropFiltersRowState.row, vt)
    : null;
  const v2BackgroundLayersDecoded = v2OwnsRows && backgroundLayersState && backgroundLayersState.available && backgroundLayersState.row
    ? legacyBackgroundLayersFromV2Row(backgroundLayersState.row, vt)
    : undefined;
  const v2AnimationStyle = v2OwnsRows && animationsState && animationsState.available && animationsState.row
    ? v2AnimationStyleFromRow(animationsState.row, vt)
    : null;
  const v2F = (word) => {
    if (!vw) return null;
    const value = readV2F32(vw, word);
    return Number.isFinite(value) ? value : null;
  };
  const v2PxLength = (unitWord, valueWord) => {
    if (!vw) return null;
    if ((vw[unitWord] >>> 0) !== STYLE_V2_UNIT.px) return null;
    return v2F(valueWord);
  };
  const v2Color = (redWord) => {
    if (!vw) return null;
    const r = v2F(redWord);
    const g = v2F(redWord + 1);
    const b = v2F(redWord + 2);
    const a = v2F(redWord + 3);
    if (r === null || g === null || b === null || a === null) return null;
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  };
  const v2Scalar = (kindWord, valueWord) => {
    if (!vw) return null;
    if ((vw[kindWord] >>> 0) !== STYLE_V2_KIND.scalar.value) return null;
    return v2F(valueWord);
  };
  const pickNonNegative = (v2Value, legacyValue) => Math.max(0, finiteOr(v2Value !== null ? v2Value : legacyValue, 0));
  const borderWidths = [
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE), f(STYLE_U32.BT)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE), f(STYLE_U32.BR)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE), f(STYLE_U32.BB)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE), f(STYLE_U32.BL)),
  ];
  const paddingWidths = [
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE), f(STYLE_U32.PT)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE), f(STYLE_U32.PR)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE), f(STYLE_U32.PB)),
    pickNonNegative(v2PxLength(STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE), f(STYLE_U32.PL)),
  ];
  const radius = [
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT), f(STYLE_U32.RADIUS_TL)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT), f(STYLE_U32.RADIUS_TR)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT), f(STYLE_U32.RADIUS_BR)),
    pickNonNegative(v2F(STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT), f(STYLE_U32.RADIUS_BL)),
  ];
  const bgColor = v2Color(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R)
    || [clamp01(f(STYLE_U32.BG_COLOR_R)), clamp01(f(STYLE_U32.BG_COLOR_G)), clamp01(f(STYLE_U32.BG_COLOR_B)), clamp01(f(STYLE_U32.BG_COLOR_A))];
  const color = v2Color(STYLE_V2_PAINT_WORD.COLOR_R)
    || [clamp01(f(STYLE_U32.COLOR_R)), clamp01(f(STYLE_U32.COLOR_G)), clamp01(f(STYLE_U32.COLOR_B)), clamp01(f(STYLE_U32.COLOR_A))];
  const borderColor = v2Color(STYLE_V2_PAINT_WORD.BORDER_COLOR_R)
    || [clamp01(f(STYLE_U32.BORDER_COLOR_R)), clamp01(f(STYLE_U32.BORDER_COLOR_G)), clamp01(f(STYLE_U32.BORDER_COLOR_B)), clamp01(f(STYLE_U32.BORDER_COLOR_A))];
  const borderStyle = vw ? (vw[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0) : u(STYLE_U32.BORDER_STYLE);
  const visibility = vw ? (vw[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0) : u(STYLE_U32.VISIBILITY);
  let display = u(STYLE_U32.DISPLAY);
  if (vw) {
    const name = V2_DISPLAY_NAME.get(vw[STYLE_V2_WORD.DISPLAY] >>> 0);
    if (name !== undefined && DISPLAY_BY_NAME[name] !== undefined && display < DISPLAY.TABLE) display = DISPLAY_BY_NAME[name];
  }
  let overflowX = u(STYLE_U32.OVERFLOW_X);
  let overflowY = u(STYLE_U32.OVERFLOW_Y);
  if (vw) {
    const xName = V2_OVERFLOW_NAME.get(vw[STYLE_V2_WORD.OVERFLOW_X] >>> 0);
    const yName = V2_OVERFLOW_NAME.get(vw[STYLE_V2_WORD.OVERFLOW_Y] >>> 0);
    if (xName !== undefined && OVERFLOW_BY_NAME[xName] !== undefined) overflowX = OVERFLOW_BY_NAME[xName];
    if (yName !== undefined && OVERFLOW_BY_NAME[yName] !== undefined) overflowY = OVERFLOW_BY_NAME[yName];
  }
  let zIndex = i32(STYLE_U32.Z_INDEX);
  if (vw && (vw[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0) === STYLE_V2_KIND.zIndex.integer) {
    zIndex = vw[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
  }
  let lineHeight = Math.max(0, finiteOr(f(STYLE_U32.LINE_HEIGHT), 0));
  if (vw && (vw[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0) === STYLE_V2_KIND.lineHeight.px) {
    const pxLineHeight = v2F(STYLE_V2_WORD.LINE_HEIGHT_VALUE);
    if (pxLineHeight !== null) lineHeight = Math.max(0, pxLineHeight);
  }
  let textAlign = enumKeyName(u(STYLE_U32.TEXT_ALIGN), TEXT_ALIGN, 'left');
  if (vw) {
    const name = V2_TEXT_ALIGN_NAME.get(vw[STYLE_V2_WORD.TEXT_ALIGN] >>> 0);
    if (name !== undefined && LEGACY_TEXT_ALIGN_CODE_BY_NAME[name] !== undefined) textAlign = name;
  }
  const v2LetterSpacing = vw ? v2F(STYLE_V2_PAINT_WORD.LETTER_SPACING) : null;
  const letterSpacing = v2LetterSpacing !== null ? v2LetterSpacing : finiteOr(f(STYLE_U32.LETTER_SPACING), 0);
  const v2FontWeight = vw ? v2F(STYLE_V2_PAINT_WORD.FONT_WEIGHT) : null;
  const fontWeight = normalizeFontWeight(v2FontWeight !== null ? v2FontWeight : f(STYLE_U32.FONT_WEIGHT));
  const fontSize = Math.max(0, finiteOr(v2Scalar(STYLE_V2_WORD.FONT_SIZE_KIND, STYLE_V2_WORD.FONT_SIZE_VALUE), Math.max(0, finiteOr(f(STYLE_U32.FONT_SIZE), 16))));
  const opacity = clamp01(finiteOr(v2Scalar(STYLE_V2_WORD.OPACITY_KIND, STYLE_V2_WORD.OPACITY_VALUE), f(STYLE_U32.OPACITY)));
  const textTransformCode = vw ? (vw[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0) : u(STYLE_U32.TEXT_TRANSFORM);
  const fontFamilyStrId = refValue(u(STYLE_U32.FONT_FAMILY_STR_ID));
  let fontFamilyInfo = resolveFontFamilyInfo(sideTables, fontFamilyStrId);
  if (textExtrasAvailable) {
    const fontFamilyId = textExtrasRow && textExtrasRow.fontFamilyId !== undefined ? (textExtrasRow.fontFamilyId >>> 0) : 0;
    if (fontFamilyId === 0) {
      fontFamilyInfo = { name: null, list: null, css: null };
    } else {
      const familyCss = v2InternerValue(vt, 'fontFamilies', fontFamilyId);
      if (typeof familyCss === 'string') {
        const list = parseFontFamilyList(familyCss);
        fontFamilyInfo = {
          name: parseFontFamilyName(familyCss),
          list,
          css: list && list.length > 0 ? formatFontFamilyList(list) : null,
        };
      }
    }
  }
  const shadowRefValue = refValue(u(STYLE_U32.AUX_SHADOW_REF));
  // M1260: the packed StyleRecord has no text-shadow slot, so the text half
  // of the grouped shadow side-table entry (or the resolver box-extras
  // `textShadow`/`text_shadows` list) supplies the static layers for every
  // real resolver-produced element/pseudo record. Without this the whole
  // text-shadow list vanished on the StyleRecord path (glyph.textShadow
  // undefined). Missing/empty stays [] like defaultNormalizedStyle.
  let textShadowRef = [];
  let shadowMeta = null;
  if (shadowState && shadowState.available) {
    const shadowSplit = v2ShadowLayerSplit(shadowState.row);
    shadowMeta = { available: true, boxLayers: shadowSplit.box, textLayers: shadowSplit.text };
    textShadowRef = normalizeTextShadowLayers({ textShadow: shadowSplit.text });
  } else {
    // Dead extras read guard (M172): only consult extras/side tables when the
    // shadow row is unavailable; an available row (incl. word 0) owns the field.
    let layers = [];
    try {
      if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
        layers = normalizeTextShadowLayers(
          extras.textShadow !== undefined ? extras.textShadow : extras.text_shadows,
        );
      }
    } catch (_textShadowExtrasError) {
      layers = [];
    }
    if (layers.length === 0) {
      try {
        const grouped = resolveSideRef(sideTables, 'shadow', shadowRefValue);
        if (grouped && Array.isArray(grouped.textShadow)) {
          layers = normalizeTextShadowLayers(grouped.textShadow);
        }
      } catch (_textShadowGroupedError) {
        layers = [];
      }
    }
    textShadowRef = layers;
  }
  const boxFields = mergeBoxExtrasFields({
    objectFit: null,
    objectPositionRaw: null,
    backdropBlur: Math.max(0, finiteOr(f(STYLE_U32.BACKDROP_BLUR), 0)),
    clipPath: null,
    resolvedClipPath: null,
    clipBox: null,
    filter: null,
    backdropFilter: null,
    fontVariantNumeric: null,
    animation: null,
    transition: null,
    backgroundLayers: null,
    textGradient: null,
    textStroke: null,
    // M850: extras carry no textOverflow/textDecoration slots in the contract; read raw (like
    // textGradient) so plain-style/extras producers can still declare them.
    // M871: same raw read for the `::selection` declaration.
    textOverflow: null,
    textDecoration: null,
    selectionStyle: null,
    transformOrigin: null,
  }, extras, {
    skipV2OwnedFields: {
      clipPath: v2ClipOwned,
      filter: v2FilterChain !== null,
      backdropFilter: v2BackdropFilterChain !== null,
      animation: Boolean(v2AnimationStyle),
      transition: Boolean(v2AnimationStyle),
      backgroundLayers: v2BackgroundLayersDecoded !== undefined,
      objectFit: v2ImagesOwned,
      objectPosition: v2ImagesOwned,
      textStroke: v2TextExtrasOwned,
      textFillColor: v2TextExtrasOwned,
      fontVariantNumeric: v2TextExtrasOwned,
      fontStyle: v2TextExtrasOwned,
      whiteSpace: v2TextExtrasOwned,
      wordBreak: v2TextExtrasOwned,
      overflowWrap: v2TextExtrasOwned,
    },
  });
  const legacyBackdropBlur = Math.max(0, finiteOr(f(STYLE_U32.BACKDROP_BLUR), 0));
  let textStroke = boxFields.textStroke;
  let textFillColor = boxFields.textFillColor;
  let fontVariantNumeric = boxFields.fontVariantNumeric;
  // M184: a present+decoded textExtras row owns stroke/fill/variant; absent
  // (word 0) or undecodable rows keep the extras fallback merged above.
  if (v2TextExtrasOwned) {
    textStroke = v2TextExtrasDecoded.textStroke;
    textFillColor = v2TextExtrasDecoded.textFillColor;
    fontVariantNumeric = v2TextExtrasDecoded.fontVariantNumeric;
  }
  let clipPath = boxFields.clipPath;
  let resolvedClipPath = boxFields.resolvedClipPath;
  let clipBox = boxFields.clipBox;
  if (v2ClipOwned) {
    clipPath = v2DecodedClip;
    if (boxFields.resolvedClipPath === null) {
      resolvedClipPath = null;
      clipBox = null;
    } else {
      resolvedClipPath = boxFields.resolvedClipPath;
      clipBox = boxFields.clipBox;
    }
  }
  const filter = v2FilterChain !== null ? v2FilterChain : boxFields.filter;
  let backdropFilter;
  let backdropBlur;
  if (v2BackdropFilterChain !== null) {
    backdropFilter = v2BackdropFilterChain;
    backdropBlur = v2BackdropFilterChain.length > 0
      ? backdropBlurFromFilterChain(v2BackdropFilterChain)
      : legacyBackdropBlur;
  } else {
    backdropFilter = boxFields.backdropFilter;
    backdropBlur = boxFields.backdropBlur;
  }
  let objectFit = boxFields.objectFit;
  let objectPosition = boxFields.objectPosition;
  // M184: a present+decoded images row owns object-fit/object-position; absent
  // (word 0) or undecodable rows keep the extras fallback merged above.
  if (v2ImagesOwned) {
    const fitNorm = v2ImagesDecoded.fit;
    const positionText = v2ImagesDecoded.position;
    const declares = (fitNorm !== null && fitNorm !== DEFAULT_OBJECT_FIT)
      || (positionText !== null && positionText !== DEFAULT_OBJECT_POSITION);
    if (declares && fitNorm !== null) {
      objectFit = fitNorm;
      objectPosition = positionText;
    } else {
      objectFit = null;
      objectPosition = null;
    }
  }
  let imageMeta = null;
  if (v2ImagesRow !== null) {
    const resourceId = v2ImagesRow.resourceId !== undefined ? (v2ImagesRow.resourceId >>> 0) : 0;
    if (resourceId === 0) {
      imageMeta = { available: true, url: null };
    } else {
      const url = v2InternerValue(vt, 'resources', resourceId);
      if (typeof url === 'string' && url !== '') imageMeta = { available: true, url };
    }
  }
  // M184: font-style / white-space / word-break / overflow-wrap follow the
  // textExtras row when owned; otherwise the legacy channels (record slot /
  // v2 word for white-space, BoxExtras extras for all four) apply.
  let fontStyle = 'normal';
  let whiteSpace = enumKeyName(u(STYLE_U32.WHITE_SPACE), WHITE_SPACE, 'normal');
  if (vw) {
    const name = V2_WHITE_SPACE_NAME.get(vw[STYLE_V2_WORD.WHITE_SPACE] >>> 0);
    if (name !== undefined && LEGACY_WHITE_SPACE_CODE_BY_NAME[name] !== undefined) whiteSpace = name;
  }
  let wordBreak = 'normal';
  let overflowWrap = 'normal';
  if (v2TextExtrasOwned) {
    if (v2TextExtrasDecoded.fontStyle !== null) fontStyle = v2TextExtrasDecoded.fontStyle;
    if (v2TextExtrasDecoded.whiteSpace !== null) whiteSpace = v2TextExtrasDecoded.whiteSpace;
    if (v2TextExtrasDecoded.wordBreak !== null) wordBreak = v2TextExtrasDecoded.wordBreak;
    if (v2TextExtrasDecoded.overflowWrap !== null) overflowWrap = v2TextExtrasDecoded.overflowWrap;
  } else {
    if (boxFields.fontStyle !== null) fontStyle = boxFields.fontStyle;
    if (boxFields.whiteSpace !== null) whiteSpace = boxFields.whiteSpace;
    if (boxFields.wordBreak !== null) wordBreak = boxFields.wordBreak;
    if (boxFields.overflowWrap !== null) overflowWrap = boxFields.overflowWrap;
  }
  let transformOrigin = boxFields.transformOrigin;
  let transformMeta = null;
  if (transformsState && transformsState.available) {
    const row = transformsState.row;
    if (!row) {
      transformOrigin = null;
      transformMeta = { available: true, record: null };
    } else {
      const originCandidate = v2TransformOriginFromRow(row);
      if (originCandidate !== undefined) transformOrigin = originCandidate;
      const record = v2TransformRecordFromRow(row);
      if (record !== undefined) transformMeta = { available: true, record };
    }
  }
  let gradientMeta = null;
  const gradientsState = v2RowState(v2ctx, 'gradients');
  if (gradientsState && gradientsState.available) {
    if (!gradientsState.row) {
      gradientMeta = { available: true, raw: null };
    } else {
      const raw = legacyGradientFromV2Row(gradientsState.row);
      if (raw !== undefined) gradientMeta = { available: true, raw };
    }
  }
  let backgroundLayersMeta = null;
  if (backgroundLayersState && backgroundLayersState.available) {
    if (!backgroundLayersState.row) {
      backgroundLayersMeta = { available: true, layers: null };
    } else {
      const layers = legacyBackgroundLayersFromV2Row(backgroundLayersState.row, vt);
      if (layers !== undefined) backgroundLayersMeta = { available: true, layers };
    }
  }
  const animationStyleMeta = v2AnimationStyle;
  let animation = boxFields.animation;
  let transition = boxFields.transition;
  if (animationStyleMeta) {
    let rawAnimation = null;
    let rawTransition = null;
    if (extras && typeof extras === 'object' && !Array.isArray(extras)) {
      try {
        if (animationStyleMeta.animations.length > 0 && typeof extras.animation === 'string') rawAnimation = extras.animation;
        if (animationStyleMeta.transitions.length > 0 && typeof extras.transition === 'string') rawTransition = extras.transition;
      } catch (_rawShorthandError) {
        rawAnimation = null;
        rawTransition = null;
      }
    }
    animation = rawAnimation !== null
      ? rawAnimation
      : (animationStyleMeta.animations.length > 0 ? serializeAnimationShorthand(animationStyleMeta.animations) : null);
    transition = rawTransition !== null
      ? rawTransition
      : (animationStyleMeta.transitions.length > 0 ? serializeTransitionShorthand(animationStyleMeta.transitions) : null);
  }
  const style = {
    bgColor,
    color,
    borderColor,
    borderWidths,
    borderWidth: Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]),
    borderStyle,
    radius,
    // M992: a raw border-radius declaration on the style/extras wins at paint
    // time (resolved against the element box in resolveBoxRadii); the f32
    // slots above only carry already-resolved px (viewport-based for `%`).
    radiusRaw: radiusRawFromStyleFields(extras),
    opacity,
    // M1474: the packed StyleRecord has no slot for either property; both ride
    // the extras record (runtime folds the resolver effective map into extras).
    mixBlendMode: boxFields.mixBlendMode,
    isolation: boxFields.isolation,
    zIndex,
    display,
    visibility,
    visibilityExplicit: true,
    overflowX,
    overflowY,
    transform: normalizeMatrix(refValue(u(STYLE_U32.TRANSFORM_REF))),
    transformRef: refValue(u(STYLE_U32.TRANSFORM_REF)),
    shadowRef: shadowRefValue,
    textShadowRef,
    gradRef: refValue(u(STYLE_U32.GRAD_REF)),
    backgroundLayers: boxFields.backgroundLayers,
    textGradient: boxFields.textGradient,
    bgImageResId: refValue(u(STYLE_U32.BG_IMAGE_RES_ID)),
    objectFit,
    objectPosition,
    backdropBlur,
    flags: u(STYLE_U32.FLAGS),
    fontSize,
    letterSpacing,
    fontFamilyStrId,
    lineHeight,
    fontWeight,
    fontStyle,
    fontFamily: fontFamilyInfo.name,
    fontFamilyList: fontFamilyInfo.list,
    fontFamilyCss: fontFamilyInfo.css,
    clipPath,
    resolvedClipPath,
    clipBox,
    filter,
    backdropFilter,
    fontVariantNumeric,
    animation,
    transition,
    backgroundClip: boxFields.backgroundClip,
    textFillColor,
    textStroke,
    // M850: a StyleRecord has no text-overflow / text-decoration slot; explicit style
    // fields and box extras still supply both (merged raw, extras-supplied values).
    // M871: same for the `::selection` declaration.
    textOverflow: boxFields.textOverflow,
    textDecoration: boxFields.textDecoration,
    selectionStyle: boxFields.selectionStyle,
    transformOrigin,
    paddingWidths,
    whiteSpace,
    wordBreak,
    overflowWrap,
    textAlign,
    textTransform: enumKeyName(textTransformCode, TEXT_TRANSFORM, 'none'),
  };
  // Rev2/rev3 words 126/127 are the single v2 source for the extras-only
  // fields; when the payload carries a non-default value it wins over the
  // legacy extras fallback. A zero-extras rev2/rev3 row keeps the legacy
  // values so the mixed path stays byte-equal to the legacy oracle. Rev3
  // word 126 bit 20 supplies background-clip:text (M441/M447).
  if (v2ctx && ((vw[STYLE_V2_WORD.SCHEMA_REV] >>> 0) === STYLE_RECORD_V2_SCHEMA_REV_V2
    || (vw[STYLE_V2_WORD.SCHEMA_REV] >>> 0) === STYLE_RECORD_V2_SCHEMA_REV_V3)) {
    const rev2Decoded = decodeStyleRecordV2Strict(
      vw,
      vt && Array.isArray(vt.gradients) ? { gradientRegistrySize: vt.gradients.length } : undefined,
    );
    const rev2Fields = v2Rev2ExtrasStyleFields(rev2Decoded, vt, {
      bgColor: style.bgColor,
      color: style.color,
      radius: style.radius,
    });
    if (rev2Fields.mixBlendMode !== 'normal') style.mixBlendMode = rev2Fields.mixBlendMode;
    if (rev2Fields.isolation !== 'auto') style.isolation = rev2Fields.isolation;
    if (rev2Fields.textDecoration !== null) style.textDecoration = rev2Fields.textDecoration;
    if (rev2Fields.selectionStyle !== null) style.selectionStyle = rev2Fields.selectionStyle;
    if (rev2Fields.textGradient !== null) style.textGradient = rev2Fields.textGradient;
    if (rev2Fields.radiusRaw !== null) style.radiusRaw = rev2Fields.radiusRaw;
    if (rev2Fields.backgroundClipText) style.backgroundClip = 'text';
  }
  if (v2ctx) {
    attachStyleV2Meta(style, {
      shadow: shadowMeta,
      transform: transformMeta,
      gradient: gradientMeta,
      backgroundLayers: backgroundLayersMeta,
      image: imageMeta,
      animationStyle: animationStyleMeta,
    });
  }
  return style;
}


function lookupFontFamilyValue(sideTables, ref) {
  if (!sideTables || typeof sideTables !== 'object') return undefined;
  for (const key of ['fontFamilies', 'fontFamily', 'families']) {
    const table = sideTables[key];
    if (table === undefined || table === null) continue;
    let value;
    if (typeof table === 'function') value = table(ref);
    else if (Array.isArray(table) || ArrayBuffer.isView(table)) value = table[ref];
    else if (typeof table.get === 'function') value = table.get(ref);
    else if (typeof table === 'object') value = table[ref];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}


// Resolves an M513 `FONT_FAMILY_STR_ID` handle through `sideTables.fontFamilies` (array/Map/get/function/object).
export function resolveFontFamilyName(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'string') return parseFontFamilyName(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyName(value);
}


/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the complete family
 * name list. Null when the handle cannot be resolved or the value has no family names.
 */
export function resolveFontFamilyList(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (Array.isArray(ref)) return ref.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
  if (typeof ref === 'string') return parseFontFamilyList(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyList(typeof value === 'string' ? value : String(value));
}


/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the canonical complete
 * CSS family list string (e.g. `Arial, sans-serif`). Null when unresolved/empty.
 */
export function resolveFontFamilyCss(sideTables, ref) {
  const names = resolveFontFamilyList(sideTables, ref);
  return names && names.length > 0 ? formatFontFamilyList(names) : null;
}


function resolveFontFamilyInfo(sideTables, ref) {
  const empty = { name: null, list: null, css: null };
  if (ref === undefined || ref === null) return empty;
  if (typeof ref === 'string' || Array.isArray(ref)) {
    const list = resolveFontFamilyList(null, ref);
    return {
      name: list && list.length > 0 ? list[0] : (typeof ref === 'string' ? parseFontFamilyName(ref) : null),
      list,
      css: list && list.length > 0 ? formatFontFamilyList(list) : null,
    };
  }
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return empty;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (typeof value !== 'string') return empty;
  const list = parseFontFamilyList(value);
  return {
    name: parseFontFamilyName(value),
    list,
    css: list && list.length > 0 ? formatFontFamilyList(list) : null,
  };
}


function positiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}


// Natural size for object-fit math: resource entry fields first, then the IMG host readback (`naturalWidth`).
export function naturalSizeOf(resource, node) {
  const fromResource = resource && typeof resource === 'object'
    ? [
      positiveFinite(resource.naturalWidth) || positiveFinite(resource.width),
      positiveFinite(resource.naturalHeight) || positiveFinite(resource.height),
    ]
    : [null, null];
  const fromNode = node && typeof node === 'object'
    ? [positiveFinite(node.naturalWidth), positiveFinite(node.naturalHeight)]
    : [null, null];
  const width = fromResource[0] !== null ? fromResource[0] : fromNode[0];
  const height = fromResource[1] !== null ? fromResource[1] : fromNode[1];
  if (width === null || height === null || !(width > 0) || !(height > 0)) return null;
  return { width, height };
}


// One axis of CSS `object-position`: a percentage resolves against (content - concrete) so 50% centers and
// 100% aligns the far edge; a px length offsets from the content-box start. Keywords map to 0%/50%/100%.
function parseObjectPositionToken(token, axis) {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (axis === 'x' && (t === 'left' || t === 'start')) return { percent: 0 };
  if (axis === 'x' && (t === 'right' || t === 'end')) return { percent: 1 };
  if (axis === 'y' && (t === 'top' || t === 'start')) return { percent: 0 };
  if (axis === 'y' && (t === 'bottom' || t === 'end')) return { percent: 1 };
  if (t === 'center') return { percent: 0.5 };
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2] === '%' || match[2] === undefined ? { percent: value / 100 } : { px: value };
}


function classifyObjectPositionToken(token) {
  if (token === 'left' || token === 'right') return 'x';
  if (token === 'top' || token === 'bottom') return 'y';
  if (token === 'center' || token === 'start' || token === 'end') return 'flex';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%)?$/.test(token)) return 'len';
  return 'unknown';
}


function specToOffset(spec, free) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? spec.percent : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? spec.px : 0;
  return percent * free + px;
}


function offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH) {
  return {
    x: xSpec ? specToOffset(xSpec, contentW - concreteW) : (contentW - concreteW) / 2,
    y: ySpec ? specToOffset(ySpec, contentH - concreteH) : (contentH - concreteH) / 2,
  };
}


// `<keyword> <offset>` group of the 3/4-value forms: the offset moves inward from the keyword edge,
// so `right 10px` leaves a 10px gap at the right edge and `right 10%` sits 10% of the free space from it.
function keywordOffsetSpec(keyword, axis, offsetToken) {
  const offset = parseObjectPositionToken(offsetToken, axis);
  if (!offset) return null;
  const base = parseObjectPositionToken(keyword, axis);
  const fromEnd = base !== null && base.percent === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}


// CSS Values 4 §8.3 `<position-two>`: with no length/percentage both values are keywords and
// `left`/`right` claim X while `top`/`bottom` claim Y in either order (`center left` is
// `left center`); `center`/`start`/`end` fill the remaining axis in order. As soon as a
// length/percentage appears the form is positional — `[left|center|right|<lp>] [top|center|bottom|<lp>]` —
// so `40px top` and `right 40%` are valid but `top 20px`, `bottom 10%` and `15px left` are not.
function positionTwoValueSpecs(tokens) {
  const classes = tokens.map((token) => classifyObjectPositionToken(token));
  if (classes[0] !== 'len' && classes[1] !== 'len') {
    let xSpec = null;
    let ySpec = null;
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] === 'x') {
        if (xSpec !== null) return null;
        xSpec = parseObjectPositionToken(tokens[i], 'x');
      } else if (classes[i] === 'y') {
        if (ySpec !== null) return null;
        ySpec = parseObjectPositionToken(tokens[i], 'y');
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] !== 'flex') continue;
      if (xSpec === null) xSpec = parseObjectPositionToken(tokens[i], 'x');
      else if (ySpec === null) ySpec = parseObjectPositionToken(tokens[i], 'y');
      else return null;
    }
    return { xSpec, ySpec };
  }
  if (classes[0] === 'y' || classes[1] === 'x') return null;
  return { xSpec: parseObjectPositionToken(tokens[0], 'x'), ySpec: parseObjectPositionToken(tokens[1], 'y') };
}


// CSS Values 4 §8.3 `<position-four>`: two `<edge keyword> <offset>` groups, one for each axis,
// in either order; the offset moves inward from its keyword edge. `center` takes no offset and
// cannot head a group. There is no three-value form in `<position>` (that is `<bg-position>`).
function positionFourValueSpecs(tokens) {
  const groups = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const keyword = tokens[i];
    const cls = classifyObjectPositionToken(keyword);
    if ((cls !== 'x' && cls !== 'y' && cls !== 'flex') || keyword === 'center') return null;
    if (classifyObjectPositionToken(tokens[i + 1]) !== 'len') return null;
    groups.push({ keyword, cls, offsetToken: tokens[i + 1] });
  }
  let xSpec = null;
  let ySpec = null;
  const flexGroups = [];
  for (const group of groups) {
    if (group.cls === 'flex') {
      flexGroups.push(group);
      continue;
    }
    const spec = keywordOffsetSpec(group.keyword, group.cls, group.offsetToken);
    if (spec === null) return null;
    if (group.cls === 'x') {
      if (xSpec !== null) return null;
      xSpec = spec;
    } else {
      if (ySpec !== null) return null;
      ySpec = spec;
    }
  }
  for (const group of flexGroups) {
    const axis = xSpec === null ? 'x' : 'y';
    const spec = keywordOffsetSpec(group.keyword, axis, group.offsetToken);
    if (spec === null) return null;
    if (axis === 'x') xSpec = spec;
    else ySpec = spec;
  }
  if (xSpec === null || ySpec === null) return null;
  return { xSpec, ySpec };
}


// CSS Values 4 §8.3 `<position>` token grammar (1/2/4 values only; CSS Images 3 gives
// `object-position` the `<position>` type, not `<bg-position>`). An unknown token anywhere
// invalidates the whole value, as do a duplicated explicit axis and a three-value form;
// callers fall back to centered 50%/50% (the CSS initial value) on null specs.
function positionTokenSequenceSpecs(tokens) {
  if (tokens.length === 0) return null;
  if (tokens.some((token) => classifyObjectPositionToken(token) === 'unknown')) return null;
  if (tokens.length === 1) {
    const token = tokens[0];
    if (classifyObjectPositionToken(token) === 'y') return { xSpec: null, ySpec: parseObjectPositionToken(token, 'y') };
    return { xSpec: parseObjectPositionToken(token, 'x'), ySpec: null };
  }
  if (tokens.length === 2) return positionTwoValueSpecs(tokens);
  if (tokens.length === 4) return positionFourValueSpecs(tokens);
  return null;
}


function objectPositionOffsets(raw, contentW, contentH, concreteW, concreteH) {
  const fallback = { x: (contentW - concreteW) / 2, y: (contentH - concreteH) / 2 };
  if (raw === undefined || raw === null) return fallback;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const tokens = Array.from(raw, (value) => (value === undefined || value === null ? '' : String(value).trim().toLowerCase()));
    const specs = positionTokenSequenceSpecs(tokens);
    return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
  }
  if (typeof raw === 'object') {
    const xRaw = raw.x !== undefined ? raw.x : raw[0];
    const yRaw = raw.y !== undefined ? raw.y : raw[1];
    let xSpec = null;
    let ySpec = null;
    if (xRaw !== undefined && xRaw !== null) {
      xSpec = parseObjectPositionToken(String(xRaw), 'x');
      if (xSpec === null) return fallback;
    }
    if (yRaw !== undefined && yRaw !== null) {
      ySpec = parseObjectPositionToken(String(yRaw), 'y');
      if (ySpec === null) return fallback;
    }
    return offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH);
  }
  if (typeof raw !== 'string') return fallback;
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return fallback;
  const specs = positionTokenSequenceSpecs(tokens);
  return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
}


/**
 * Pure: resolve an IMG element's concrete object size, content-box offset and cropped UV for an
 * `object-fit` mode. `contentRect`/`rect` are layout `{x,y,w,h}` boxes; `resourceUv` anchors the math
 * (full image `[0,0,1,1]` or an atlas sub-rect). Returns null when dimensions are unknown so callers can
 * fall back to the legacy full-image quad. The emitted UV is always mapped back into `resourceUv`.
 */
export function resolveObjectFitGeometry(input = {}) {
  const fit = normalizeObjectFit(input.fit !== undefined ? input.fit : input.objectFit);
  if (fit === null) return null;
  const content = normalizeRect(input.contentRect);
  const natural = input.natural && typeof input.natural === 'object'
    ? { width: positiveFinite(input.natural.width), height: positiveFinite(input.natural.height) }
    : null;
  if (!content || !natural || natural.width === null || natural.height === null) return null;
  if (!(content.w > 0) || !(content.h > 0)) return null;
  const resourceUv = normalizeUv(input.resourceUv) || DEFAULT_UV.slice();
  const uSpan = resourceUv[2] - resourceUv[0];
  const vSpan = resourceUv[3] - resourceUv[1];
  let concreteW;
  let concreteH;
  if (fit === OBJECT_FIT.FILL) {
    concreteW = content.w;
    concreteH = content.h;
  } else if (fit === OBJECT_FIT.NONE) {
    concreteW = natural.width;
    concreteH = natural.height;
  } else if (fit === OBJECT_FIT.CONTAIN) {
    const scale = Math.min(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else if (fit === OBJECT_FIT.SCALE_DOWN) {
    const scale = Math.min(1, Math.min(content.w / natural.width, content.h / natural.height));
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else {
    const scale = Math.max(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  }
  const offsets = objectPositionOffsets(input.position, content.w, content.h, concreteW, concreteH);
  const x = content.x + offsets.x;
  const y = content.y + offsets.y;
  const cropLeft = Math.max(0, content.x - x);
  const cropTop = Math.max(0, content.y - y);
  const cropRight = Math.max(0, x + concreteW - (content.x + content.w));
  const cropBottom = Math.max(0, y + concreteH - (content.y + content.h));
  const visibleW = Math.max(0, concreteW - cropLeft - cropRight);
  const visibleH = Math.max(0, concreteH - cropTop - cropBottom);
  const fracX0 = concreteW > 0 ? cropLeft / concreteW : 0;
  const fracY0 = concreteH > 0 ? cropTop / concreteH : 0;
  const fracX1 = concreteW > 0 ? (cropLeft + visibleW) / concreteW : 1;
  const fracY1 = concreteH > 0 ? (cropTop + visibleH) / concreteH : 1;
  return {
    fit,
    rect: { x: x + cropLeft, y: y + cropTop, w: visibleW, h: visibleH },
    concreteRect: { x, y, w: concreteW, h: concreteH },
    contentRect: { x: content.x, y: content.y, w: content.w, h: content.h },
    uvRect: [
      resourceUv[0] + fracX0 * uSpan,
      resourceUv[1] + fracY0 * vSpan,
      resourceUv[0] + fracX1 * uSpan,
      resourceUv[1] + fracY1 * vSpan,
    ],
    naturalSize: { width: natural.width, height: natural.height },
  };
}


export function normalizeFilterChain(raw) {
  // M851 r2 (P2-B): cloneExtraValue walks own keys, so a throwing accessor or a
  // Proxy entry would propagate out of normalizeStyle/emitItem and abort the
  // frame build. A hostile entry degrades to [] (none) like normalizeStyle's
  // other hostile-read guards; a good entry before a hostile one degrades the
  // whole chain to [] rather than partially cloning it.
  let list;
  try {
    if (!Array.isArray(raw)) return [];
    list = raw;
  } catch (_hostileFilterChainError) {
    return [];
  }
  const out = [];
  try {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      out.push(cloneExtraValue(entry));
    }
  } catch (_hostileFilterChainError) {
    return [];
  }
  return out;
}


const ELLIPSIS_CHAR = '…';

export const ELLIPSIS_CODE_POINT = 0x2026;

export const ELLIPSIS_PROBE_TEXT = `${ELLIPSIS_CHAR}${ELLIPSIS_CHAR}`;

// M1439: negative synthetic node id for the per-plan U+2026 provider probe, so it can never collide
// with a real node id.
export const ELLIPSIS_PROBE_NODE_ID = -123456789;

const TEXT_DECORATION_LINES = Object.freeze(['underline', 'overline', 'line-through', 'blink']);

const TEXT_DECORATION_STYLES = Object.freeze(['solid', 'double', 'dotted', 'dashed', 'wavy']);

// `text-overflow` keyword extraction (M850), mirroring air-layout M740/M790: accepts a bare keyword
// string (trailing `!important` stripped), a `{ textOverflow | 'text-overflow' | value | text }` box,
// or a `cssText`/declaration string carrying a `text-overflow:` declaration (last valid wins).
// Returns `'ellipsis' | 'clip' | null`; never throws on hostile getters.
export function normalizeTextOverflow(raw) {
  try {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const bare = trimmed.toLowerCase().replace(/\s*!important\s*$/, '');
      if (bare === 'ellipsis' || bare === 'clip') return bare;
      let found = null;
      for (const decl of trimmed.split(';')) {
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        if (decl.slice(0, idx).trim().toLowerCase() !== 'text-overflow') continue;
        const val = decl.slice(idx + 1).trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
        if (val === 'ellipsis' || val === 'clip') found = val;
      }
      return found;
    }
    if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      const inner = raw.textOverflow !== undefined ? raw.textOverflow
        : (raw['text-overflow'] !== undefined ? raw['text-overflow'] : (raw.value !== undefined ? raw.value : raw.text));
      if (inner !== undefined && inner !== raw) return normalizeTextOverflow(inner);
      const css = raw.cssText;
      if (typeof css === 'string') return normalizeTextOverflow(css);
      const getProp = raw.getPropertyValue;
      if (typeof getProp === 'function') return normalizeTextOverflow(getProp.call(raw, 'text-overflow'));
    }
  } catch (_e) {
    return null;
  }
  return null;
}


function textOverflowFromStyleFields(source) {
  if (source === null || source === undefined || typeof source !== 'object') return null;
  try {
    const direct = normalizeTextOverflow(
      source.textOverflow !== undefined ? source.textOverflow : source['text-overflow'],
    );
    if (direct) return direct;
  } catch (_e) { /* fall through */ }
  try {
    if (typeof source.cssText === 'string') {
      const fromCss = normalizeTextOverflow(source.cssText);
      if (fromCss) return fromCss;
    }
  } catch (_e) { /* ignore */ }
  try {
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      const fromGetter = normalizeTextOverflow(getProp.call(source, 'text-overflow'));
      if (fromGetter) return fromGetter;
    }
  } catch (_e) { /* ignore */ }
  return null;
}


function parseDecorationColorToken(token, currentColor) {
  if (typeof token !== 'string') return undefined;
  const t = token.trim();
  if (!t) return undefined;
  if (t.toLowerCase() === 'currentcolor') {
    const current = normalizeColor4(currentColor, null);
    return current ? current.slice() : null;
  }
  try {
    const parsed = parseColor(t, normalizeColor4(currentColor, null)
      ? { r: currentColor[0], g: currentColor[1], b: currentColor[2], a: currentColor[3] }
      : currentColor);
    if (parsed && typeof parsed === 'object') {
      const color = normalizeColor4(parsed, null);
      if (color) return color;
    }
  } catch (_e) { /* fall through */ }
  const direct = normalizeColor4(token, null);
  return direct || undefined;
}


const DECORATION_META = Symbol('textDecorationMeta');


function stripImportantSuffix(text) {
  return typeof text === 'string' ? text.trim().replace(/\s*!important\s*$/i, '').trim() : '';
}


function parseDecorationLengthToken(token, fontSize, rootFontSize, options = {}) {
  const allowNegative = options && options.allowNegative === true;
  let value = null;
  if (typeof token === 'number') {
    value = Number.isFinite(token) ? token : null;
  } else if (typeof token === 'string') {
    const t = stripImportantSuffix(token).toLowerCase();
    if (!t || t === 'auto' || t === 'from-font') return null;
    const len = parseLength(t);
    if (!len || len.unit === 'auto' || len.unit === 'none') return null;
    value = resolveLength(len, {
      parentFontSize: fontSize,
      rootFontSize,
      percentBase: fontSize,
    });
  }
  if (value === null || !Number.isFinite(value)) return null;
  if (!allowNegative && value < 0) return null;
  return value;
}


function parseDecorationThicknessValue(value, fontSize, rootFontSize) {
  if (typeof value === 'string') {
    const t = stripImportantSuffix(value).toLowerCase();
    if (t === 'from-font') return 'from-font';
    if (!t || t === 'auto') return null;
  }
  const px = parseDecorationLengthToken(value, fontSize, rootFontSize, { allowNegative: false });
  return px === null ? null : px;
}


function withDecorationMeta(record, meta) {
  if (!record || typeof record !== 'object') return record;
  if (meta && Object.keys(meta).length > 0) {
    try {
      Object.defineProperty(record, DECORATION_META, {
        value: meta,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    } catch (_e) { /* non-fatal */ }
  }
  return record;
}


export function decorationMetaOf(record) {
  if (!record || typeof record !== 'object') return null;
  try {
    return record[DECORATION_META] || null;
  } catch (_e) {
    return null;
  }
}


function applyDeclarationText(text, onProperty) {
  if (typeof text !== 'string' || typeof onProperty !== 'function') return;
  for (const part of splitTopLevel(text, ';')) {
    let colon = -1;
    let depth = 0;
    let quote = null;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    let prop = part.slice(0, colon).trim().toLowerCase().replace(/\s+/g, '');
    if (!prop) continue;
    if (prop === 'textdecoration') prop = 'text-decoration';
    else if (prop === 'textdecorationline') prop = 'text-decoration-line';
    else if (prop === 'textdecorationstyle') prop = 'text-decoration-style';
    else if (prop === 'textdecorationcolor') prop = 'text-decoration-color';
    else if (prop === 'textdecorationthickness') prop = 'text-decoration-thickness';
    else if (prop === 'textunderlineoffset') prop = 'text-underline-offset';
    onProperty(prop, stripImportantSuffix(part.slice(colon + 1)));
  }
}


/**
 * Pure: normalize a `text-decoration` declaration set into the runtime record
 * `{ lines, style, color, thickness, offset }` (`color: null` = currentColor,
 * `thickness`: resolved px, `'from-font'`, or null for auto; `offset`: resolved px
 * or null for auto). Accepts shorthand strings (including `none` alone), declaration
 * strings (`text-decoration-line: ...`), pre-shaped `{ lines }` records, and longhand
 * fields (camelCase or kebab; longhands win over shorthand as in the CSS cascade).
 */
export function normalizeTextDecoration(raw, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fontSize = typeof opts.fontSize === 'number' && Number.isFinite(opts.fontSize) && opts.fontSize > 0 ? opts.fontSize : 16;
  const rootFontSize = typeof opts.rootFontSize === 'number' && Number.isFinite(opts.rootFontSize) && opts.rootFontSize > 0 ? opts.rootFontSize : DEFAULT_ROOT_FONT_SIZE;
  const currentColor = Array.isArray(opts.currentColor) ? opts.currentColor : null;
  try {
    if (raw === null || raw === undefined) return null;
    const linesFound = new Set();
    let style = 'solid';
    let color = null;
    let thickness = null;
    let offset = null;
    let explicitColor = false;
    let explicitThickness = false;
    let colorInitial = false;
    let linesReset = false;

    const resetInitial = () => {
      style = 'solid';
      color = null;
      thickness = null;
      offset = null;
      explicitColor = true;
      colorInitial = true;
      explicitThickness = false;
    };
    const applyColorToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        color = null;
        explicitColor = true;
        colorInitial = true;
        return;
      }
      if (low === 'inherit') return;
      if (low === 'currentcolor') {
        color = currentColor ? currentColor.slice(0, 4) : null;
        explicitColor = true;
        colorInitial = false;
        return;
      }
      if (typeof value === 'string') {
        const parsedColor = parseDecorationColorToken(value, currentColor);
        if (parsedColor !== undefined) {
          color = parsedColor;
          explicitColor = true;
          colorInitial = false;
        }
      } else {
        const normalizedColor = normalizeColor4(value, null);
        if (normalizedColor) {
          color = normalizedColor;
          explicitColor = true;
          colorInitial = false;
        }
      }
    };
    const applyThicknessToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'auto' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        thickness = null;
        explicitThickness = true;
        return;
      }
      const parsed = parseDecorationThicknessValue(value, fontSize, rootFontSize);
      if (parsed !== null) {
        thickness = parsed;
        explicitThickness = true;
      }
    };
    const applyOffsetToken = (value) => {
      if (value === null || value === undefined) return;
      const low = typeof value === 'string' ? stripImportantSuffix(value).toLowerCase() : '';
      if (low === 'auto' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
        offset = null;
        return;
      }
      const parsed = parseDecorationLengthToken(value, fontSize, rootFontSize, { allowNegative: true });
      if (parsed !== null) offset = parsed;
    };
    const addLineToken = (token) => {
      if (typeof token !== 'string') return;
      const t = token.trim().toLowerCase();
      if (TEXT_DECORATION_LINES.includes(t)) {
        linesFound.add(t);
        linesReset = false;
      }
    };
    const applyLineList = (value) => {
      if (typeof value === 'string') {
        const tokens = splitValueTokens(stripImportantSuffix(value));
        const lowAll = tokens.map((t) => t.trim().toLowerCase()).filter(Boolean);
        if (lowAll.includes('none') || lowAll.includes('initial') || lowAll.includes('unset') || lowAll.includes('revert')) {
          linesFound.clear();
          linesReset = true;
          return;
        }
        for (const low of lowAll) addLineToken(low);
      } else if (Array.isArray(value)) {
        linesFound.clear();
        for (const entry of value) addLineToken(entry);
      }
    };
    const applyStyleToken = (value) => {
      if (typeof value !== 'string') return;
      const low = stripImportantSuffix(value).toLowerCase();
      if (TEXT_DECORATION_STYLES.includes(low)) style = low;
      else if (low === 'initial' || low === 'unset') style = 'solid';
    };
    const applyShorthand = (value) => {
      if (typeof value !== 'string') return;
      const cleaned = stripImportantSuffix(value);
      const lowTrim = cleaned.toLowerCase();
      if (lowTrim === 'none') {
        linesFound.clear();
        linesReset = true;
        return;
      }
      if (lowTrim === 'initial' || lowTrim === 'unset' || lowTrim === 'revert' || lowTrim === 'revert-layer') {
        linesFound.clear();
        linesReset = true;
        resetInitial();
        return;
      }
      const tokens = splitValueTokens(cleaned);
      if (tokens.some((t) => t.trim().toLowerCase() === 'none')) {
        linesFound.clear();
        linesReset = true;
        return;
      }
      for (const token of tokens) {
        const t = token.trim();
        if (!t) continue;
        const low = t.toLowerCase();
        if (TEXT_DECORATION_LINES.includes(low)) {
          linesFound.add(low);
          linesReset = false;
          continue;
        }
        if (TEXT_DECORATION_STYLES.includes(low)) {
          style = low;
          continue;
        }
        if (low === 'auto' || low === 'from-font') {
          applyThicknessToken(low);
          continue;
        }
        if (low === 'initial' || low === 'unset') {
          color = null;
          explicitColor = true;
          colorInitial = true;
          thickness = null;
          continue;
        }
        const parsedColor = parseDecorationColorToken(t, currentColor);
        if (parsedColor !== undefined || low === 'currentcolor') {
          applyColorToken(low === 'currentcolor' ? 'currentcolor' : t);
          continue;
        }
        const parsedLength = parseDecorationLengthToken(t, fontSize, rootFontSize, { allowNegative: false });
        if (parsedLength !== null) {
          thickness = parsedLength;
          explicitThickness = true;
        }
      }
    };
    const applyPreset = (obj) => {
      for (const entry of obj.lines) addLineToken(entry);
      if (linesFound.size === 0 && obj.line !== undefined) addLineToken(obj.line);
      const presetStyle = obj.textDecorationStyle !== undefined ? obj.textDecorationStyle
        : (obj['text-decoration-style'] !== undefined ? obj['text-decoration-style'] : obj.style);
      applyStyleToken(presetStyle);
      applyColorToken(obj.color !== undefined ? obj.color
        : (obj.textDecorationColor !== undefined ? obj.textDecorationColor : obj['text-decoration-color']));
      applyThicknessToken(obj.textDecorationThickness !== undefined ? obj.textDecorationThickness
        : (obj['text-decoration-thickness'] !== undefined ? obj['text-decoration-thickness'] : obj.thickness));
      applyOffsetToken(obj.textUnderlineOffset !== undefined ? obj.textUnderlineOffset
        : (obj['text-underline-offset'] !== undefined ? obj['text-underline-offset'] : obj.offset));
    };
    const applyLonghands = (obj, includeBare) => {
      const lineValue = obj.textDecorationLine !== undefined ? obj.textDecorationLine : obj['text-decoration-line'];
      if (lineValue !== undefined) applyLineList(lineValue);
      const styleValue = obj.textDecorationStyle !== undefined ? obj.textDecorationStyle : obj['text-decoration-style'];
      if (styleValue !== undefined) applyStyleToken(styleValue);
      else if (includeBare && typeof obj.style === 'string' && TEXT_DECORATION_STYLES.includes(obj.style.trim().toLowerCase())) {
        applyStyleToken(obj.style);
      }
      applyColorToken(obj.textDecorationColor !== undefined ? obj.textDecorationColor : obj['text-decoration-color']);
      applyThicknessToken(obj.textDecorationThickness !== undefined ? obj.textDecorationThickness
        : (obj['text-decoration-thickness'] !== undefined ? obj['text-decoration-thickness'] : obj.thickness));
      applyOffsetToken(obj.textUnderlineOffset !== undefined ? obj.textUnderlineOffset
        : (obj['text-underline-offset'] !== undefined ? obj['text-underline-offset'] : obj.offset));
    };
    if (typeof raw === 'string') {
      if (raw.indexOf(':') >= 0) {
        applyDeclarationText(raw, (prop, value) => {
          if (prop === 'text-decoration') applyShorthand(value);
          else if (prop === 'text-decoration-line') applyLineList(value);
          else if (prop === 'text-decoration-style') applyStyleToken(value);
          else if (prop === 'text-decoration-color') applyColorToken(value);
          else if (prop === 'text-decoration-thickness') applyThicknessToken(value);
          else if (prop === 'text-underline-offset') applyOffsetToken(value);
        });
      } else {
        applyShorthand(raw);
      }
    } else if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
      if (Array.isArray(raw.lines) && raw.lines.length > 0) {
        applyPreset(raw);
      } else {
        const shorthand = raw.textDecoration !== undefined ? raw.textDecoration : raw['text-decoration'];
        if (shorthand !== undefined && shorthand !== null) {
          if (typeof shorthand === 'string') applyShorthand(shorthand);
          else if (shorthand && typeof shorthand === 'object') {
            if (Array.isArray(shorthand.lines)) applyPreset(shorthand);
            else if (shorthand.value !== undefined) applyShorthand(shorthand.value);
          }
        }
        applyLonghands(raw, true);
      }
    } else {
      return null;
    }
    if (linesFound.size === 0) return null;
    const meta = {};
    if (linesReset) meta.noneReset = true;
    if (Array.isArray(currentColor)) meta.originColor = currentColor.slice(0, 4);
    if (explicitColor) {
      meta.colorMode = colorInitial ? 'initial' : (color ? 'explicit' : 'currentcolor');
    }
    if (explicitThickness) meta.thicknessExplicit = true;
    const resolvedThickness = typeof thickness === 'number' ? thickness : (thickness === 'from-font' ? 'from-font' : null);
    return withDecorationMeta({
      lines: TEXT_DECORATION_LINES.filter((line) => linesFound.has(line)),
      style,
      color: color ? color.slice() : null,
      thickness: resolvedThickness,
      offset,
    }, meta);
  } catch (_e) {
    return null;
  }
}


// M850: resolve the effective text-decoration record for one style-ish source set.
// Priority order: a pre-shaped record (`source.textDecoration` object with lines) beats the
// shorthand/longhand fields on the same source; longhands override shorthand components.
// `baseColor` supplies currentColor so `currentColor` tokens resolve eagerly when known.
function textDecorationFromFields(source, fontSize, rootFontSize, baseColor) {
  if (!source || typeof source !== 'object') return null;
  try {
    const fontPx = typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize > 0
      ? fontSize
      : (isStyleRecord(source) ? Math.max(1, finiteOr(readStyleF32(source, STYLE_U32.FONT_SIZE), 16)) : Math.max(1, finiteOr(source.fontSize, 16)));
    const rootPx = typeof rootFontSize === 'number' && Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : DEFAULT_ROOT_FONT_SIZE;
    const record = source.textDecoration !== undefined ? source.textDecoration : source['text-decoration'];
    if (record && typeof record === 'object' && !Array.isArray(record) && Array.isArray(record.lines) && record.lines.length > 0) {
      return normalizeTextDecoration(record, { fontSize: fontPx, rootFontSize: rootPx, currentColor: baseColor });
    }
    return normalizeTextDecoration(source, { fontSize: fontPx, rootFontSize: rootPx, currentColor: baseColor });
  } catch (_e) {
    return null;
  }
}


export function cloneTextDecoration(record) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.lines)) return null;
  const thickness = record.thickness === 'from-font'
    ? 'from-font'
    : (typeof record.thickness === 'number' && Number.isFinite(record.thickness) ? record.thickness : null);
  const cloned = {
    lines: record.lines.slice(),
    style: typeof record.style === 'string' ? record.style : 'solid',
    color: Array.isArray(record.color) ? record.color.slice() : null,
    thickness,
    offset: typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null,
  };
  const meta = decorationMetaOf(record);
  return withDecorationMeta(cloned, meta ? { ...meta } : null);
}


// M871: `::selection` style record `{ backgroundColor, color }` (either channel
// may be null = undeclared). Platform defaults paint a semi-opaque highlight
// behind selected glyphs; a declared `color` also recolors the glyph fill.
export const DEFAULT_SELECTION_STYLE = Object.freeze({
  backgroundColor: Object.freeze([0.2, 0.45, 0.85, 0.45]),
  color: null,
});


function selectionColorValue(value, currentColor) {
  try {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') {
      const parsed = parseDecorationColorToken(value, currentColor);
      return parsed === undefined ? null : parsed;
    }
    return normalizeColor4(value, null);
  } catch (_e) {
    return null;
  }
}


export function cloneSelectionStyle(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || ArrayBuffer.isView(record)) return null;
  try {
    const backgroundColor = record.backgroundColor !== undefined
      ? selectionColorValue(record.backgroundColor, null)
      : null;
    const color = record.color !== undefined ? selectionColorValue(record.color, null) : null;
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}


/**
 * Pure (M871): normalize a `::selection` declaration into
 * `{ backgroundColor, color }` (RGBA arrays or null per channel). Accepts a
 * declaration string (`background-color: …; color: …`, last valid wins, also
 * the `background` shorthand), a declaration record
 * (`{ backgroundColor | 'background-color' | background, color, … }`), or a
 * wrapper carrying `selectionStyle` / `'::selection'` / `selection`. Colors
 * accept CSS strings (via the decoration color parser, `currentColor`
 * resolved through `options.currentColor`) and array/object RGBA forms.
 * Returns null when neither channel declares a usable color; never throws
 * on hostile getters.
 */
export function normalizeSelectionStyle(raw, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const currentColor = Array.isArray(opts.currentColor) ? opts.currentColor : null;
  try {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) return null;
      let backgroundColor = null;
      let color = null;
      let found = false;
      for (const decl of text.split(';')) {
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        const prop = decl.slice(0, idx).trim().toLowerCase();
        const value = decl.slice(idx + 1).trim().replace(/\s*!important\s*$/i, '').trim();
        if (!value) continue;
        if (prop === 'background-color' || prop === 'background') {
          const parsed = selectionColorValue(value, currentColor);
          if (parsed) { backgroundColor = parsed; found = true; }
        } else if (prop === 'color') {
          const parsed = selectionColorValue(value, currentColor);
          if (parsed) { color = parsed; found = true; }
        }
      }
      return found ? { backgroundColor, color } : null;
    }
    if (typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return null;
    for (const key of ['selectionStyle', '::selection', '::Selection', 'selection']) {
      let inner;
      try { inner = raw[key]; } catch (_e) { continue; }
      if (inner === undefined || inner === null || inner === raw) continue;
      if (typeof inner !== 'string' && (typeof inner !== 'object' || Array.isArray(inner))) continue;
      const nested = normalizeSelectionStyle(inner, { currentColor });
      if (nested) return nested;
    }
    const backgroundColor = selectionColorValue(firstDefinedValue([
      raw.backgroundColor, raw['background-color'], raw.background,
      raw.selectionBackgroundColor, raw.selectionBgColor, raw.selectionBackground,
    ]), currentColor);
    const color = selectionColorValue(firstDefinedValue([
      raw.color, raw.selectionColor, raw.foregroundColor,
    ]), currentColor);
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}


// M871: explicit selection channels on a style/extras source. Plain
// `backgroundColor`/`color` fields are the element's own paint and never count
// as a `::selection` declaration here; only `selectionStyle` / `'::selection'`
// records and the flat `selectionBackground*` / `selectionColor` spellings do.
function selectionStyleFromFields(source, currentColor) {
  if (!source || typeof source !== 'object') return null;
  try {
    for (const key of ['selectionStyle', '::selection', '::Selection']) {
      let inner;
      try { inner = source[key]; } catch (_e) { continue; }
      if (inner === undefined || inner === null || inner === source) continue;
      const nested = normalizeSelectionStyle(inner, { currentColor });
      if (nested) return nested;
    }
    const backgroundColor = selectionColorValue(firstDefinedValue([
      source.selectionBackgroundColor, source.selectionBgColor, source.selectionBackground,
    ]), currentColor);
    const color = selectionColorValue(source.selectionColor, currentColor);
    if (!backgroundColor && !color) return null;
    return { backgroundColor, color };
  } catch (_e) {
    return null;
  }
}


// M871: resolve which of `raw`'s glyphs are selected. `raw.selection` carries
// two different meanings, split first: a range array/object (`selectionRangeFromValue`
// parses it) is a *range*, never a whole-run/per-glyph truth flag — otherwise a
// run with `selection: [1, 3]` would select the whole run; only a scalar
// `selection` (`true`/`false`/`'true'`/`'false'`) is a declared flag. Used
// at glyph level, run level and node level uniformly.
//    `flag`: declared scalar flag from host metadata (`selected` / `isSelected`
//      / `inSelection` / `highlighted` / `selectionActive` booleans or strings,
//      a scalar `selection`, or a `state: 'selected'` marker): `true`/`false`
//      when declared, `undefined` otherwise.
//    `range`: normalized `{ start, end }` code-point range from any of
//      `selectionRange` / `selectedRange` / `selection`, or `null`.
function selectionInfoOf(raw) {
  let flag = undefined;
  let range = null;
  try {
    if (!raw || typeof raw !== 'object') return { flag, range };
    for (const key of ['selected', 'isSelected', 'inSelection', 'highlighted', 'selectionActive']) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (value === true) { flag = true; break; }
      if (value === false) { flag = false; break; }
      if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        if (t === 'true') { flag = true; break; }
        if (t === 'false') { flag = false; break; }
      }
    }
    range = selectionRangeFromValue(raw.selectionRange ?? raw.selectedRange ?? raw.selection);
    if (flag === undefined) {
      const sel = raw.selection;
      if (sel === true) flag = true;
      else if (sel === false) flag = false;
      else if (typeof sel === 'string') {
        const t = sel.trim().toLowerCase();
        if (t === 'true') flag = true;
        else if (t === 'false') flag = false;
      }
      if (flag === undefined && raw.state === 'selected') flag = true;
    }
    return { flag, range };
  } catch (_e) {
    return { flag, range };
  }
}


function selectionFlagValue(raw) {
  return selectionInfoOf(raw).flag;
}


function selectionRangeEndpoint(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  if (value && typeof value === 'object') {
    const inner = value.offset !== undefined ? value.offset
      : (value.index !== undefined ? value.index : value.position);
    return selectionRangeEndpoint(inner);
  }
  return null;
}


// M871: normalize a host selection range (`[start, end]`, `{ start, end }`,
// `{ startOffset, endOffset }`, `{ from, to }`, …) into `{ start, end }`
// code-point indices over a run's glyphs. Backward ranges swap; empty,
// negative-start or unparseable ranges return null.
function selectionRangeFromValue(value) {
  try {
    if (!value || typeof value !== 'object') return null;
    let startRaw;
    let endRaw;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      if (value.length < 2) return null;
      startRaw = value[0];
      endRaw = value[1];
    } else {
      startRaw = firstDefinedValue([value.startOffset, value.start, value.from, value.begin, value.offsetStart]);
      endRaw = firstDefinedValue([value.endOffset, value.end, value.to, value.offsetEnd]);
      if (startRaw === undefined || endRaw === undefined) return null;
    }
    let start = selectionRangeEndpoint(startRaw);
    let end = selectionRangeEndpoint(endRaw);
    if (start === null || end === null || start < 0 || end < 0) return null;
    if (end < start) { const swap = start; start = end; end = swap; }
    if (!(end > start)) return null;
    return { start, end };
  } catch (_e) {
    return null;
  }
}


// M871: resolve which of a run's glyphs are selected. Explicit per-glyph flags
// (from `normalizeGlyph`'s `selection` stamp when present) win outright
// (unflagged glyphs are unselected); otherwise the run-level range, otherwise
// the node's range, otherwise a scalar `selection: true`, otherwise nothing.
// A range-valued `selection` (array/range record) on the run or node is
// applied purely as that range — never as a whole-run selection. No host
// selection metadata at all keeps plans byte-identical (no highlight items).
export function selectionFlagsForRun(run, node) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  let anyFlag = false;
  const flags = glyphs.map((glyph) => {
    const flag = selectionFlagValue(glyph);
    if (flag !== undefined) anyFlag = true;
    return flag === true;
  });
  if (anyFlag) return flags;
  let range = null;
  let wholeRun = false;
  try {
    const runInfo = selectionInfoOf(run);
    const runRanges = [];
    if (runInfo.range) runRanges.push(runInfo.range);
    if (run && Array.isArray(run.selectionRanges)) {
      for (const entry of run.selectionRanges) {
        const parsed = selectionRangeFromValue(entry);
        if (parsed) runRanges.push(parsed);
      }
    }
    if (runRanges.length > 0) {
      const flags = glyphs.map(() => false);
      for (const one of runRanges) {
        for (let i = Math.max(0, one.start); i < Math.min(one.end, glyphs.length); i++) flags[i] = true;
      }
      return flags;
    }
    if (runInfo.flag === true) wholeRun = true;
    else {
      const nodeInfo = selectionInfoOf(node);
      if (nodeInfo.range) range = nodeInfo.range;
      else if (nodeInfo.flag === true) wholeRun = true;
    }
  } catch (_e) {
    range = null;
    wholeRun = false;
  }
  if (wholeRun) return glyphs.map(() => true);
  if (!range) return glyphs.map(() => false);
  return glyphs.map((_, i) => i >= range.start && i < range.end);
}


// M871: merge consecutive selected glyphs into layout-space highlight segments
// (same baseline row only), mirroring the decoration bar segmentation.
export function selectionSegmentsForRun(run, flags) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  const segments = [];
  glyphs.forEach((glyph, i) => {
    if (!flags || !flags[i]) return;
    const last = segments.length > 0 ? segments[segments.length - 1] : null;
    if (last && last.end === i - 1
      && Math.abs(last.rect.y - glyph.rect.y) <= TEXT_PAINT_EPS
      && Math.abs(last.rect.h - glyph.rect.h) <= TEXT_PAINT_EPS) {
      const maxX = Math.max(last.rect.x + last.rect.w, glyph.rect.x + glyph.rect.w);
      last.rect.x = Math.min(last.rect.x, glyph.rect.x);
      last.rect.w = maxX - last.rect.x;
      last.end = i;
    } else {
      segments.push({
        rect: { x: glyph.rect.x, y: glyph.rect.y, w: glyph.rect.w, h: glyph.rect.h },
        start: i,
        end: i,
      });
    }
  });
  return segments;
}


// M850: allow soft wrapping per CSS Text 3 §5.2 (ellipsis only applies to nowrap
// single-line text). Mirrors air-layout `allowsSoftWrap` on the normalized keyword.
export function allowsSoftWrapKeyword(whiteSpace) {
  if (typeof whiteSpace !== 'string') return whiteSpace === WHITE_SPACE.NORMAL || whiteSpace === WHITE_SPACE.PRE_WRAP || whiteSpace === WHITE_SPACE.PRE_LINE || whiteSpace === 5;
  return whiteSpace === 'normal' || whiteSpace === 'pre-wrap' || whiteSpace === 'prewrap'
    || whiteSpace === 'pre-line' || whiteSpace === 'preline' || whiteSpace === 'break-spaces';
}


// M851: air-style chains carry `{ type, value }` entries while air-composite
// `buildFilterState` consumes CSS strings or `{ functions: [{ name, value }] }`
// records. Adapt one normalized chain entry at a time so the composite builder
// stays the single source of truth for stepwise matrices / clamping / alpha.
function filterChainEntryToCompositeFunction(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  let type = entry.type !== undefined ? entry.type : entry.name;
  if (typeof type !== 'string') return null;
  type = type.trim().toLowerCase();
  if (type === 'hue-rotate' || type === 'hue_rotate' || type === 'huerotate') type = 'hue-rotate';
  if (type === 'blur') {
    const raw = entry.value !== undefined ? entry.value : (entry.radius !== undefined ? entry.radius : entry.px);
    const radius = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    return { name: 'blur', value: radius };
  }
  if (type === 'drop-shadow' || type === 'drop_shadow' || type === 'dropshadow') {
    // buildFilterState only needs presence for `needsOffscreenPass` / unsupported
    // reporting; the structured shadow geometry stays on the item `filter` chain
    // metadata for the composite shadow pass to consume.
    return { name: 'drop-shadow', value: entry };
  }
  if (type === 'url') return { name: 'url', value: entry.url !== undefined ? entry.url : entry.value };
  const raw = entry.value !== undefined ? entry.value : (entry.amount !== undefined ? entry.amount : 1);
  return { name: type, value: raw };
}


function isIdentityFilterStep(step) {
  if (!step || typeof step !== 'object') return true;
  const matrix = step.matrix;
  const offset = step.offset || step.offsets;
  const identity = Array.isArray(matrix) && matrix.length === 9
    && matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0
    && matrix[3] === 0 && matrix[4] === 1 && matrix[5] === 0
    && matrix[6] === 0 && matrix[7] === 0 && matrix[8] === 1;
  const zeroOffset = !Array.isArray(offset) || offset.length === 0
    || offset.every((v) => Number(v) === 0);
  return identity && zeroOffset;
}


// M851: decide whether a normalized `style.filter` chain carries paint work the
// composite pass must apply. Identity-only and unsupported-only (`url(...)`)
// chains paint nothing and emit no filter item (byte-identical legacy plans).
function filterChainHasPaintWork(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  for (const entry of chain) {
    const fn = filterChainEntryToCompositeFunction(entry);
    if (!fn) continue;
    if (fn.name === 'blur') {
      if (typeof fn.value === 'number' && fn.value > 0) return true;
      continue;
    }
    if (fn.name === 'drop-shadow') return true;
    if (fn.name === 'url') continue;
    if (fn.name === 'opacity') {
      const v = typeof fn.value === 'number' && Number.isFinite(fn.value) ? fn.value : 1;
      if (v !== 1) return true;
      continue;
    }
    if (fn.name === 'hue-rotate') {
      const v = typeof fn.value === 'number' && Number.isFinite(fn.value) ? fn.value : 0;
      if (v !== 0) return true;
      continue;
    }
    // Color-matrix functions are paint work even at their identity parameter
    // (brightness(1) etc. still run the stepwise pipeline in the composite
    // contract); the identity short-circuit below only drops chains whose
    // built steps all collapse to the identity matrix.
    return true;
  }
  return false;
}


export function cloneFilterState(state) {
  if (!state || typeof state !== 'object') return null;
  const copy = { ...state };
  if (Array.isArray(state.steps)) {
    copy.steps = state.steps.map((step) => ({
      ...step,
      matrix: Array.isArray(step.matrix) ? step.matrix.slice() : step.matrix,
      offset: Array.isArray(step.offset) ? step.offset.slice()
        : (Array.isArray(step.offsets) ? step.offsets.slice() : step.offset),
    }));
  }
  if (Array.isArray(state.functions)) {
    copy.functions = state.functions.map((fn) => (fn && typeof fn === 'object' ? { ...fn } : fn));
  }
  if (Array.isArray(state.unsupported)) copy.unsupported = state.unsupported.slice();
  if (Array.isArray(state.warnings)) copy.warnings = state.warnings.slice();
  if (Array.isArray(state.matrix)) copy.matrix = state.matrix.slice();
  if (Array.isArray(state.colorMatrix)) copy.colorMatrix = state.colorMatrix.slice();
  if (Array.isArray(state.offset)) copy.offset = state.offset.slice();
  if (Array.isArray(state.colorOffset)) copy.colorOffset = state.colorOffset.slice();
  return copy;
}


/**
 * Pure (M851): build the air-composite filter state for one normalized element
 * `filter` chain through `buildFilterState`. Returns null when the chain is
 * absent/empty, carries no paint work (identity-only / unsupported-only), or
 * the composite builder fails closed on hostile entries — the plan then keeps
 * the legacy `filter` chain metadata with no composite item. Never throws.
 */
export function buildElementFilterState(chain) {
  // M851 r2 (P2-B): the classification/adaptation reads run before the
  // buildFilterState try/catch, so a throwing accessor or a Proxy entry would
  // propagate out of here into paintBoxSurface/buildRenderPlan. Reading a
  // hostile chain fails closed to null (legacy filter metadata only), exactly
  // like the normalizeStyle hostile-read guards elsewhere in this module.
  let hasPaintWork;
  let functions;
  try {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    hasPaintWork = filterChainHasPaintWork(chain);
    if (!hasPaintWork) return null;
    functions = [];
    for (const entry of chain) {
      const fn = filterChainEntryToCompositeFunction(entry);
      if (fn) functions.push(fn);
    }
  } catch (_hostileChainError) {
    return null;
  }
  if (!functions || functions.length === 0) return null;
  // `normalizeParsedFilter` inside buildFilterState spreads the functions
  // record over a `parseCssFilter('none')` base, so aggregate fields that the
  // string parser would derive (blurPx sum, drop-shadow/url unsupported
  // flags) must ride along explicitly or they silently read as defaults.
  let blurPxSum = 0;
  const unsupported = [];
  for (const fn of functions) {
    if (fn.name === 'blur' && typeof fn.value === 'number' && fn.value > 0) blurPxSum += fn.value;
    if ((fn.name === 'drop-shadow' || fn.name === 'url') && !unsupported.includes(fn.name)) unsupported.push(fn.name);
  }
  let state = null;
  try {
    state = buildFilterState({
      functions,
      blurPx: blurPxSum,
      ...(unsupported.length > 0 ? { unsupported, supported: false } : {}),
    });
  } catch (_filterStateError) {
    return null;
  }
  if (!state || typeof state !== 'object') return null;
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const blurPx = typeof state.blurPx === 'number' && Number.isFinite(state.blurPx) && state.blurPx > 0
    ? state.blurPx
    : (typeof state.blur === 'number' && Number.isFinite(state.blur) ? state.blur : 0);
  const hasStepsWork = steps.length > 0 && !steps.every(isIdentityFilterStep);
  const hasAlphaWork = typeof state.alpha === 'number' && Number.isFinite(state.alpha) && state.alpha !== 1;
  const hasBlurWork = blurPx > 0;
  const hasDropShadow = functions.some((fn) => fn.name === 'drop-shadow');
  if (!hasStepsWork && !hasAlphaWork && !hasBlurWork && !hasDropShadow) return null;
  return cloneFilterState({ ...state, blurPx });
}


/**
 * Pure: normalize a `-webkit-text-stroke` side record into the runtime form
 * `{ width, color: [r,g,b,a] }` (M613/M625). Accepts the air-style resolver shape
 * `{ width, color: { r, g, b, a } }` and runtime array-color/widthPx forms (colors
 * read through `normalizeColor4`, so string colors are rejected). Returns null for
 * non-objects, non-finite or non-positive widths, unparseable colors, and
 * fully transparent strokes; never throws on hostile getters. A missing color
 * stays null here (callers may fall back to the fill color).
 */
export function normalizeTextStrokeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ArrayBuffer.isView(raw)) return null;
  let width = 0;
  try {
    width = Number(raw.width !== undefined ? raw.width : raw.widthPx);
  } catch (_e) {
    return null;
  }
  if (!Number.isFinite(width) || width <= 0) return null;
  let color = null;
  try {
    color = normalizeColor4(raw.color !== undefined ? raw.color : raw.strokeColor, null);
  } catch (_e) {
    return null;
  }
  if (!color) return null;
  if (color[3] <= 0) return null;
  return { width, color };
}


/**
 * Pure: validate + clone one transform-origin token in any producer form it reaches the plan
 * (`{x, y, z}` resolver tokens, resolved pixel `{x, y}`, or `[ox, oy]` arrays; axis values may be
 * numbers or keyword/percentage/`px` strings). Returns null for absent/invalid/hostile input, so a
 * bogus origin degrades to the legacy zero origin slots. Unknown extra axes are dropped; a present
 * `z` is kept verbatim (2D paint ignores it).
 */
export function normalizeTransformOriginRecord(raw) {
  if (typeof raw === 'string') {
    // Bare CSS origin shorthand ('left top', 'center', 'top', '10px 20%', ...): split positional
    // tokens; a lone top/bottom keyword names Y with X centered (air-input grammar), a lone other
    // token names X with Y centered. Tokens are axis-validated at resolve time.
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0 || tokens.length > 3) return null;
    const low = tokens.map((t) => t.toLowerCase());
    const isYKeyword = (t) => t === 'top' || t === 'bottom';
    if (tokens.length === 1) {
      return isYKeyword(low[0])
        ? { x: '50%', y: tokens[0] }
        : { x: tokens[0], y: '50%' };
    }
    if (isYKeyword(low[0]) && !isYKeyword(low[1])) {
      return { x: tokens[1], y: tokens[0] };
    }
    const isXKeyword = (t) => t === 'left' || t === 'right';
    if (isXKeyword(low[1]) && !isXKeyword(low[0])) {
      return { x: tokens[1], y: tokens[0] };
    }
    return { x: tokens[0], y: tokens[1] };
  }
  if (!raw || typeof raw !== 'object') return null;
  let x;
  let y;
  let z;
  try {
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length === 0) return null;
      x = raw[0];
      y = raw.length > 1 ? raw[1] : undefined;
      if (x === undefined && y === undefined) return null;
      if (typeof x !== 'number' && typeof x !== 'string') return null;
      if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') return null;
      return { x, y: y === undefined ? '50%' : y };
    }
    x = raw.x;
    y = raw.y;
    z = raw.z;
  } catch (_e) {
    return null;
  }
  if (x === undefined && y === undefined && z === undefined) return null;
  if (x !== undefined && typeof x !== 'number' && typeof x !== 'string') return null;
  if (y !== undefined && typeof y !== 'number' && typeof y !== 'string') return null;
  if (z !== undefined && z !== null && typeof z !== 'string') return null;
  const out = {
    x: x === undefined ? '50%' : x,
    y: y === undefined ? '50%' : y,
  };
  if (z !== undefined) out.z = z;
  return out;
}


// True when a box-shadow / text-shadow value carries a percentage in a length
// position (a bare `10%` token or a `calc()/clamp()/min()/max()` length
// containing `%`). Kept (M1461) as a spec guard around air-style
// `parseShadowList`: its lengthCtx resolution accepts `%` lengths even though
// CSS Backgrounds 3 / Text Decoration 3 forbid percentages in shadow <length>
// slots, so the animated parser rejects them here. Uses the canonical
// values.mjs tokenizer + parseLength; percentages inside color functions stay
// one token and parseColor owns them.
export function shadowHasPercentageLength(text) {
  for (const layerText of splitTopLevel(text, ',')) {
    for (const tok of splitValueTokens(layerText.trim())) {
      const len = parseLength(tok);
      if (!len) continue;
      if (len.unit === '%') return true;
      if (len.unit === 'calc' && len.expression && len.expression.includes('%')) return true;
    }
  }
  return false;
}


/**
 * Pure: normalize one `resolver.getBoxExtras(node)` side record into cloned, defaulted BoxExtras fields
 * (`{ objectFit, objectPosition, clipPath, filter, backdropFilter, fontVariantNumeric, animation, transition, textStroke, transformOrigin }`).
 * Returns null for non-objects. Invalid object-fit values become null; non-array filter chains become [].
 * M240: `resolvedClipPath` / `clipBox` are no longer BoxExtras contract fields and are not emitted here;
 * `mergeBoxExtrasFields` reads the computed clip-geometry channel from explicit style fields / raw extras.
 */
const BACKGROUND_CLIP_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box', 'text']);


export function normalizeBackgroundClip(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return BACKGROUND_CLIP_KEYWORDS.has(low) ? low : null;
}


export function normalizeTextFillColor(value) {
  if (value === null || value === undefined) return null;
  const color = normalizeColor4(value, null);
  if (!color) return null;
  return color.slice();
}


export function normalizeBoxExtras(raw, options) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // M172: per-field skip flags for v2 row-owned fields; transforms/background
  // layer ownership is decided per row so an absent v2 row keeps the legacy
  // BoxExtras fallback (assembly clip/backdrop/background recovery relies on it).
  // M184 adds the images-row (objectFit/objectPosition) and textExtras-row
  // (stroke/fill/variant + typography keywords) owned fields.
  const skip = options && options.skipV2OwnedFields && typeof options.skipV2OwnedFields === 'object'
    ? options.skipV2OwnedFields : null;
  const skipClipPath = Boolean(skip && skip.clipPath);
  const skipFilter = Boolean(skip && skip.filter);
  const skipBackdropFilter = Boolean(skip && skip.backdropFilter);
  const skipAnimation = Boolean(skip && skip.animation);
  const skipTransition = Boolean(skip && skip.transition);
  const skipBackgroundLayers = Boolean(skip && skip.backgroundLayers);
  const skipObjectFit = Boolean(skip && skip.objectFit);
  const skipObjectPosition = Boolean(skip && skip.objectPosition);
  const skipFontVariantNumeric = Boolean(skip && skip.fontVariantNumeric);
  const skipTextFillColor = Boolean(skip && skip.textFillColor);
  const skipTextStroke = Boolean(skip && skip.textStroke);
  const objectFitRaw = skipObjectFit
    ? null
    : (raw.objectFit !== undefined ? raw.objectFit : raw.object_fit);
  const objectPositionRaw = skipObjectPosition
    ? null
    : (raw.objectPosition !== undefined ? raw.objectPosition : raw.object_position);
  const fontVariantNumericRaw = skipFontVariantNumeric
    ? null
    : (raw.fontVariantNumeric !== undefined ? raw.fontVariantNumeric : raw.font_variant_numeric);
  const backgroundLayersRaw = skipBackgroundLayers
    ? null
    : (raw.backgroundLayers !== undefined ? raw.backgroundLayers : raw.background_layers);
  const transformOriginRaw = raw.transformOrigin !== undefined ? raw.transformOrigin : raw.transform_origin;
  return {
    objectFit: skipObjectFit ? null : normalizeObjectFit(objectFitRaw),
    objectPosition: skipObjectPosition
      ? null
      : (objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null),
    clipPath: !skipClipPath && raw.clipPath && typeof raw.clipPath === 'object' && !Array.isArray(raw.clipPath) ? cloneExtraValue(raw.clipPath) : null,
    filter: skipFilter ? [] : normalizeFilterChain(raw.filter),
    backdropFilter: skipBackdropFilter ? [] : normalizeFilterChain(raw.backdropFilter !== undefined ? raw.backdropFilter : raw.backdrop_filter),
    fontVariantNumeric: skipFontVariantNumeric
      ? null
      : (Array.isArray(fontVariantNumericRaw)
        ? fontVariantNumericRaw.filter((keyword) => typeof keyword === 'string')
        : null),
    animation: !skipAnimation && typeof raw.animation === 'string' ? raw.animation : null,
    transition: !skipTransition && typeof raw.transition === 'string' ? raw.transition : null,
    backgroundLayers: !skipBackgroundLayers && Array.isArray(backgroundLayersRaw) ? cloneExtraValue(backgroundLayersRaw) : null,
    // M791-R2: no `textGradient` key here. The strict contracts validator does not declare a
    // BoxExtras field by that name, so emitting it (cloned or null) breaks strict validation of
    // legitimate normalized output (M775). The clipped-text glyph fill still resolves an explicit
    // record from the raw extras via mergeBoxExtrasFields below; only the normalized record omits it.
    backgroundClip: normalizeBackgroundClip(raw.backgroundClip !== undefined ? raw.backgroundClip : raw.background_clip),
    textFillColor: skipTextFillColor
      ? null
      : normalizeTextFillColor(raw.textFillColor !== undefined ? raw.textFillColor : raw.text_fill_color),
    textStroke: skipTextStroke
      ? null
      : normalizeTextStrokeRecord(raw.textStroke !== undefined ? raw.textStroke : raw.text_stroke),
    // M850: the strict BoxExtras contract declares no textOverflow/textDecoration field,
    // so the normalized record never emits them (like textGradient); mergeBoxExtrasFields
    // reads both raw from extras instead.
    // M712: keep the structured origin token alive through normalization (it used to be dropped here).
    transformOrigin: normalizeTransformOriginRecord(transformOriginRaw),
  };
}


const DEFAULT_OBJECT_FIT = 'fill';

const DEFAULT_OBJECT_POSITION = '50% 50%';


// `getBoxExtras` returns a record whenever any of the eight box-extras longhands applies and always reports
// the resolver default `objectFit: 'fill'` / `objectPosition: '50% 50%'`. Adopt extras object-fit geometry
// only when the record carries a non-default fit declaration so inherited font-variant-numeric, clip-path:
// none or other unrelated extras never flip an undeclared IMG out of its legacy border-box quad.
function extrasDeclaresObjectFit(box) {
  if (!box) return false;
  if (box.objectFit !== null && box.objectFit !== DEFAULT_OBJECT_FIT) return true;
  return box.objectPosition !== null && box.objectPosition !== DEFAULT_OBJECT_POSITION;
}


function mergeBoxExtrasFields(explicit, extras, options) {
  const skip = options && options.skipV2OwnedFields && typeof options.skipV2OwnedFields === 'object'
    ? options.skipV2OwnedFields : null;
  const skipClipPath = Boolean(skip && skip.clipPath);
  const skipObjectFit = Boolean(skip && skip.objectFit);
  const skipObjectPosition = Boolean(skip && skip.objectPosition);
  const skipFontVariantNumeric = Boolean(skip && skip.fontVariantNumeric);
  const skipTextStroke = Boolean(skip && skip.textStroke);
  const skipTextFillColor = Boolean(skip && skip.textFillColor);
  const skipFontStyle = Boolean(skip && skip.fontStyle);
  const skipWhiteSpace = Boolean(skip && skip.whiteSpace);
  const skipWordBreak = Boolean(skip && skip.wordBreak);
  const skipOverflowWrap = Boolean(skip && skip.overflowWrap);
  const box = normalizeBoxExtras(extras, options);
  // M184: typography keywords are not part of the normalized BoxExtras record
  // (see normalizeBoxTypographyFields); when all four are owned by a decoded
  // v2 textExtras row the extras object is not touched at all.
  const boxTypography = (skipFontStyle && skipWhiteSpace && skipWordBreak && skipOverflowWrap)
    ? null
    : normalizeBoxTypographyFields(extras);
  let objectFit = !skipObjectFit && explicit.objectFit !== undefined ? explicit.objectFit : null;
  if (!skipObjectFit && objectFit === null && box && box.objectFit !== null && extrasDeclaresObjectFit(box)) objectFit = box.objectFit;
  let positionRaw = skipObjectPosition ? null : explicit.objectPositionRaw;
  if (!skipObjectPosition && (positionRaw === undefined || positionRaw === null) && box && box.objectPosition !== null) positionRaw = box.objectPosition;
  const objectPosition = objectFit !== null && positionRaw !== undefined && positionRaw !== null
    ? cloneExtraValue(positionRaw)
    : null;
  let backdropBlur = Math.max(0, finiteOr(explicit.backdropBlur, 0));
  if (box && box.backdropFilter.length > 0) backdropBlur = backdropBlurFromFilterChain(box.backdropFilter);
  let clipPath = explicit.clipPath !== undefined ? explicit.clipPath : null;
  if (clipPath === null && box && box.clipPath !== null) clipPath = box.clipPath;
  // M745/M240: resolved geometry only rides along with a symbolic clip it covers. It left the
  // BoxExtras contract (computed channel): read the explicit normalized-style fields first, then
  // the raw extras record the runtime clip-resolution provider stamps (cloned like textGradient).
  let resolvedClipPath = explicit.resolvedClipPath !== undefined ? explicit.resolvedClipPath : null;
  if (resolvedClipPath === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const rawResolved = extras.resolvedClipPath;
      if (rawResolved && typeof rawResolved === 'object' && !Array.isArray(rawResolved)) resolvedClipPath = cloneExtraValue(rawResolved);
    } catch (_resolvedClipError) {
      resolvedClipPath = null;
    }
  }
  let clipBox = explicit.clipBox !== undefined ? explicit.clipBox : null;
  if (clipBox === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const rawClipBox = extras.clipBox;
      if (rawClipBox && typeof rawClipBox === 'object' && !Array.isArray(rawClipBox)) clipBox = cloneExtraValue(rawClipBox);
    } catch (_clipBoxError) {
      clipBox = null;
    }
  }
  if (!skipClipPath && (clipPath === null || resolvedClipPath === null)) { resolvedClipPath = null; clipBox = null; }
  let filter = explicit.filter !== undefined ? explicit.filter : null;
  if (filter === null && box) filter = box.filter;
  let backdropFilter = explicit.backdropFilter !== undefined ? explicit.backdropFilter : null;
  if (backdropFilter === null && box) backdropFilter = box.backdropFilter;
  let fontVariantNumeric = !skipFontVariantNumeric && explicit.fontVariantNumeric !== undefined ? explicit.fontVariantNumeric : null;
  if (!skipFontVariantNumeric && fontVariantNumeric === null && box) fontVariantNumeric = box.fontVariantNumeric;
  const fontStyle = skipFontStyle
    ? null
    : (explicit.fontStyle !== undefined && explicit.fontStyle !== null
      ? explicit.fontStyle
      : (boxTypography ? boxTypography.fontStyle : null));
  const whiteSpace = skipWhiteSpace
    ? null
    : (explicit.whiteSpace !== undefined && explicit.whiteSpace !== null
      ? explicit.whiteSpace
      : (boxTypography ? boxTypography.whiteSpace : null));
  const wordBreak = skipWordBreak
    ? null
    : (explicit.wordBreak !== undefined && explicit.wordBreak !== null
      ? explicit.wordBreak
      : (boxTypography ? boxTypography.wordBreak : null));
  const overflowWrap = skipOverflowWrap
    ? null
    : (explicit.overflowWrap !== undefined && explicit.overflowWrap !== null
      ? explicit.overflowWrap
      : (boxTypography ? boxTypography.overflowWrap : null));
  const animation = explicit.animation !== undefined && explicit.animation !== null
    ? explicit.animation
    : (box ? box.animation : null);
  const transition = explicit.transition !== undefined && explicit.transition !== null
    ? explicit.transition
    : (box ? box.transition : null);
  let backgroundLayers = explicit.backgroundLayers !== undefined ? explicit.backgroundLayers : null;
  if (backgroundLayers === null && box && Array.isArray(box.backgroundLayers)) backgroundLayers = box.backgroundLayers;
  // M791: the gradient source rides the same explicit > extras merge as backgroundLayers so the clip:text
  // glyph fill can be resolved at the element visit even when the layer list comes from a provider.
  // M791-R2: the extras record is read raw (not via normalizeBoxExtras) because the normalized record
  // no longer carries `textGradient` (undeclared in the strict contracts validator); only plain-object
  // records are accepted, matching explicitBoxFieldsFromStyle.
  let textGradientSource = explicit.textGradient !== undefined ? explicit.textGradient : null;
  if (textGradientSource === null && extras && typeof extras === 'object' && !Array.isArray(extras)
    && extras.textGradient && typeof extras.textGradient === 'object' && !Array.isArray(extras.textGradient)) {
    textGradientSource = cloneExtraValue(extras.textGradient);
  }
  let textStroke = !skipTextStroke && explicit.textStroke !== undefined ? explicit.textStroke : null;
  if (!skipTextStroke && textStroke === null && box && box.textStroke) textStroke = box.textStroke;
  let backgroundClip = explicit.backgroundClip !== undefined ? explicit.backgroundClip : null;
  if (backgroundClip === null && box) backgroundClip = box.backgroundClip;
  let textFillColor = !skipTextFillColor && explicit.textFillColor !== undefined ? explicit.textFillColor : null;
  if (!skipTextFillColor && textFillColor === null && box) textFillColor = box.textFillColor;
  // M712: explicit style origin wins over the extras token; absent both means null (legacy zero slots).
  let transformOrigin = explicit.transformOrigin !== undefined ? explicit.transformOrigin : null;
  if (transformOrigin === null && box) transformOrigin = box.transformOrigin;
  // M850: text-overflow + text-decoration ride the same explicit > extras merge as textGradient:
  // both are read raw from extras (the normalized extras record omits them — no contract slot),
  // and the decoration record is cloned so styles never alias provider records.
  let textOverflow = explicit.textOverflow !== undefined ? explicit.textOverflow : null;
  if (textOverflow === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      textOverflow = textOverflowFromStyleFields(extras);
    } catch (_textOverflowError) {
      textOverflow = null;
    }
  }
  let textDecoration = explicit.textDecoration !== undefined ? explicit.textDecoration : null;
  if (textDecoration === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      const fontSizeHint = explicit.fontSizeHint;
      const hintColor = explicit.colorHint !== undefined ? explicit.colorHint : null;
      textDecoration = textDecorationFromFields(extras, fontSizeHint, explicit.rootFontSizeHint, hintColor);
    } catch (_decorationError) {
      textDecoration = null;
    }
  }
  // M871: `::selection` declaration rides the same explicit > extras merge
  // (read raw from extras — the normalized extras record has no slot for it).
  let selectionStyle = explicit.selectionStyle !== undefined ? explicit.selectionStyle : null;
  if (selectionStyle === null && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    try {
      selectionStyle = selectionStyleFromFields(extras, null);
    } catch (_selectionError) {
      selectionStyle = null;
    }
  }
  // M1474: mix-blend-mode / isolation fields ride the same explicit > extras
  // merge (the packed StyleRecord and strict BoxExtras record have no slot for
  // either; runtime resolves them from the resolver effective map into extras
  // and plain styles may declare them directly). Keywords are normalized to
  // lowercase tokens here; unsupported tokens fail at visit with a typed
  // RenderContractError carrying the node id.
  let mixBlendModeRaw = explicit.mixBlendMode !== undefined ? explicit.mixBlendMode : undefined;
  if (mixBlendModeRaw === undefined && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    mixBlendModeRaw = readKeyedPaintField(extras, MIX_BLEND_STYLE_KEYS);
  }
  let isolationRaw = explicit.isolation !== undefined ? explicit.isolation : undefined;
  if (isolationRaw === undefined && extras && typeof extras === 'object' && !Array.isArray(extras)) {
    isolationRaw = readKeyedPaintField(extras, ISOLATION_STYLE_KEYS);
  }
  return {
    objectFit,
    objectPosition,
    backdropBlur,
    clipPath,
    resolvedClipPath,
    clipBox,
    filter: Array.isArray(filter) ? filter : [],
    backdropFilter: Array.isArray(backdropFilter) ? backdropFilter : [],
    mixBlendMode: normalizeMixBlendModePaint(mixBlendModeRaw),
    isolation: normalizeIsolationPaint(isolationRaw),
    fontVariantNumeric: meaningfulFontVariantNumeric(fontVariantNumeric),
    fontStyle,
    whiteSpace,
    wordBreak,
    overflowWrap,
    animation,
    transition,
    backgroundLayers: Array.isArray(backgroundLayers) ? backgroundLayers : null,
    textGradient: textGradientSource !== null && typeof textGradientSource === 'object' ? textGradientSource : null,
    backgroundClip,
    textFillColor: textFillColor ? textFillColor.slice() : null,
    textStroke: textStroke ? { width: textStroke.width, color: textStroke.color.slice() } : null,
    textOverflow,
    textDecoration: textDecoration ? cloneTextDecoration(textDecoration) : null,
    selectionStyle: selectionStyle ? cloneSelectionStyle(selectionStyle) : null,
    transformOrigin: transformOrigin ? { ...transformOrigin } : null,
  };
}


function explicitBoxFieldsFromStyle(s) {
  const objectPositionRaw = s.objectPosition !== undefined ? s.objectPosition : s.object_position;
  const fontVariantRaw = s.fontVariantNumeric !== undefined ? s.fontVariantNumeric : s.font_variant_numeric;
  return {
    objectFit: normalizeObjectFit(s.objectFit !== undefined ? s.objectFit : s.object_fit),
    objectPositionRaw: objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null,
    backdropBlur: Math.max(0, finiteOr(s.backdropBlur, 0)),
    clipPath: s.clipPath && typeof s.clipPath === 'object' && !Array.isArray(s.clipPath) ? cloneExtraValue(s.clipPath) : null,
    resolvedClipPath: s.resolvedClipPath && typeof s.resolvedClipPath === 'object' && !Array.isArray(s.resolvedClipPath) ? cloneExtraValue(s.resolvedClipPath) : null,
    clipBox: s.clipBox && typeof s.clipBox === 'object' && !Array.isArray(s.clipBox) ? cloneExtraValue(s.clipBox) : null,
    filter: Array.isArray(s.filter) ? normalizeFilterChain(s.filter) : null,
    backdropFilter: Array.isArray(s.backdropFilter) ? normalizeFilterChain(s.backdropFilter) : null,
    // M1474: explicit mix-blend-mode / isolation declarations on plain styles
    // (kebab/camel/snake forms); extras records supply them when absent here.
    mixBlendMode: readKeyedPaintField(s, MIX_BLEND_STYLE_KEYS),
    isolation: readKeyedPaintField(s, ISOLATION_STYLE_KEYS),
    fontVariantNumeric: Array.isArray(fontVariantRaw) ? fontVariantRaw.filter((keyword) => typeof keyword === 'string') : null,
    fontStyle: typeof s.fontStyle === 'string' && s.fontStyle.length > 0 ? s.fontStyle : null,
    whiteSpace: normalizeBoxKeyword(s.whiteSpace, WHITE_SPACE_KEYWORD_SET),
    wordBreak: normalizeBoxKeyword(
      s.wordBreak !== undefined ? s.wordBreak : s['word-break'],
      WORD_BREAK_KEYWORD_SET,
    ),
    overflowWrap: normalizeBoxKeyword(
      s.overflowWrap !== undefined
        ? s.overflowWrap
        : (s['overflow-wrap'] !== undefined
          ? s['overflow-wrap']
          : (s.wordWrap !== undefined ? s.wordWrap : s['word-wrap'])),
      OVERFLOW_WRAP_KEYWORD_SET,
    ),
    animation: typeof s.animation === 'string' ? s.animation : null,
    transition: typeof s.transition === 'string' ? s.transition : null,
    backgroundLayers: Array.isArray(s.backgroundLayers) ? cloneExtraValue(s.backgroundLayers) : null,
    textGradient: (s.textGradient && typeof s.textGradient === 'object' && !Array.isArray(s.textGradient)) ? cloneExtraValue(s.textGradient) : null,
    backgroundClip: normalizeBackgroundClip(s.backgroundClip !== undefined ? s.backgroundClip : s.background_clip),
    textFillColor: normalizeTextFillColor(s.textFillColor !== undefined ? s.textFillColor : s.text_fill_color),
    textStroke: normalizeTextStrokeRecord(s.textStroke !== undefined ? s.textStroke : s.text_stroke),
    // M850: explicit text-overflow / text-decoration fields. Lengths resolve against the
    // style font size here; the currentColor token stays null (resolved at paint time).
    textOverflow: textOverflowFromStyleFields(s),
    textDecoration: textDecorationFromFields(
      s,
      Math.max(0, finiteOr(s.fontSize, 16)),
      DEFAULT_ROOT_FONT_SIZE,
      normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR),
    ),
    // M871: explicit `::selection` declaration (selectionStyle record / CSS string);
    // the style's own `color`/`backgroundColor` fields never count here.
    selectionStyle: (() => {
      try {
        return selectionStyleFromFields(s, normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR));
      } catch (_selectionError) {
        return null;
      }
    })(),
    // M712: explicit style origin (all producer forms) wins over the box-extras token in the merge.
    transformOrigin: normalizeTransformOriginRecord(
      s.transformOrigin !== undefined ? s.transformOrigin
        : (s['transform-origin'] !== undefined ? s['transform-origin']
          : (s.transform_origin !== undefined ? s.transform_origin : undefined)),
    ),
  };
}


function v2RecordWordsEqual(a, b) {
  if (a === b) return true;
  if (!(a instanceof Uint32Array) || !(b instanceof Uint32Array) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if ((a[i] >>> 0) !== (b[i] >>> 0)) return false;
  }
  return true;
}


// M308 (W3.5 S1): a 128-word StyleRecord v2 row passed as `raw` (kernel-mode
// styleOf returns the v2 row directly) normalizes through the v2-only path
// with record=null. An explicit v2 context may only contribute its tables; if
// it carries different words the input is ambiguous and fails closed.
function normalizeStyleV2RowRaw(rawRow, v2) {
  const v2ctx = normalizeStyleV2Context(v2);
  if (v2ctx && !v2RecordWordsEqual(v2ctx.words, rawRow)) {
    throw new StyleRecordV2NormalizeError(
      'V2_ROW_CONFLICT',
      'styleOf() returned a v2 row that differs from the explicit v2 context words',
      { field: 'words' },
    );
  }
  return normalizeStyleRecordV2Only({ words: rawRow, tables: v2ctx ? v2ctx.tables : null });
}


export function normalizeStyle(raw, sideTables, extras, v2) {
  if (raw instanceof Uint32Array && raw.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
    return normalizeStyleV2RowRaw(raw, v2);
  }
  if (!raw || typeof raw !== 'object') {
    // M308: raw==null + valid v2 context normalizes from v2 alone (v2-only
    // provider path); an invalid v2 row/ref fails closed typed instead of
    // silently returning defaults.
    const v2ctx = normalizeStyleV2Context(v2);
    if (v2ctx) return normalizeStyleRecordV2Only(v2ctx);
    const base = defaultNormalizedStyle();
    if (extras === undefined || extras === null) return base;
    const fields = mergeBoxExtrasFields({
      objectFit: null,
      objectPositionRaw: null,
      backdropBlur: 0,
      clipPath: null,
      resolvedClipPath: null,
      clipBox: null,
      filter: null,
      backdropFilter: null,
      fontVariantNumeric: null,
      animation: null,
      transition: null,
      backgroundLayers: null,
      backgroundClip: null,
      textFillColor: null,
      textStroke: null,
      textOverflow: null,
      textDecoration: null,
      selectionStyle: null,
      transformOrigin: null,
    }, extras);
    return {
      ...base,
      ...fields,
      fontStyle: fields.fontStyle !== null ? fields.fontStyle : base.fontStyle,
      whiteSpace: fields.whiteSpace !== null ? fields.whiteSpace : base.whiteSpace,
      wordBreak: fields.wordBreak !== null ? fields.wordBreak : base.wordBreak,
      overflowWrap: fields.overflowWrap !== null ? fields.overflowWrap : base.overflowWrap,
    };
  }
  if (isStyleRecord(raw)) return normalizeStyleRecord(raw, sideTables, extras, v2);
  const s = raw;
  const borderWidths = normalizeSides4(
    s.borderWidths !== undefined ? s.borderWidths : (s.borderWidth !== undefined ? s.borderWidth : [s.borderWidthTop, s.borderWidthRight, s.borderWidthBottom, s.borderWidthLeft]),
    ZERO4,
  ).map((v) => Math.max(0, v));
  const borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  const borderStyle = s.borderStyle !== undefined
    ? enumFrom(s.borderStyle, BORDER_STYLE_BY_NAME, BORDER_STYLE.NONE)
    : (borderWidth > 0 ? BORDER_STYLE.SOLID : BORDER_STYLE.NONE);
  let transform = null;
  let transformRef = null;
  if (s.transform !== undefined && s.transform !== null) {
    transform = matrixRecordCoeffs(s.transform) ? s.transform : normalizeMatrix(s.transform);
    if (!transform && typeof s.transform === 'number') transformRef = refValue(s.transform);
  }
  if (s.transformRef !== undefined && s.transformRef !== null) {
    transformRef = refValue(s.transformRef);
  }
  const shadowRef = s.shadowRef !== undefined ? refValue(s.shadowRef) : refValue(s.shadow);
  const gradRef = s.gradRef !== undefined
    ? refValue(s.gradRef)
    : (s.gradientRef !== undefined ? refValue(s.gradientRef) : (s.gradient !== undefined ? refValue(s.gradient) : refValue(s.backgroundGradient)));
  const bgImageResId = s.bgImageResId !== undefined
    ? refValue(s.bgImageResId)
    : (s.backgroundImage !== undefined ? refValue(s.backgroundImage) : refValue(s.bgImage));
  const explicitFields = explicitBoxFieldsFromStyle(s);
  explicitFields.fontSizeHint = Math.max(1, finiteOr(s.fontSize, 16));
  explicitFields.rootFontSizeHint = DEFAULT_ROOT_FONT_SIZE;
  explicitFields.colorHint = normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR);
  const boxFields = mergeBoxExtrasFields(explicitFields, extras);
  const fontSize = Math.max(0, finiteOr(s.fontSize, 16));
  const fontFamilyStrId = refValue(s.fontFamilyStrId);
  const sideInfo = fontFamilyStrId !== null ? resolveFontFamilyInfo(sideTables, fontFamilyStrId) : { name: null, list: null, css: null };
  let plainName = null;
  let plainList = null;
  let plainCss = null;
  // Prefer complete family-list fields over the single-name `fontFamily` compat field: pre-normalized
  // styles carry `fontFamily` (first name) together with `fontFamilyList` / `fontFamilyCss`, and a second
  // normalization pass must not truncate the list back to the first family.
  if (Array.isArray(s.fontFamilyList)) {
    const names = s.fontFamilyList.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
    if (names.length > 0) plainList = names;
  }
  if (plainList === null && typeof s.fontFamilyCss === 'string') {
    const names = parseFontFamilyList(s.fontFamilyCss);
    if (names && names.length > 0) plainList = names;
  }
  if (typeof s.fontFamily === 'string') {
    if (plainList === null) {
      const names = parseFontFamilyList(s.fontFamily);
      if (names && names.length > 0) plainList = names;
    }
    if (plainList === null) plainName = parseFontFamilyName(s.fontFamily);
  }
  if (plainList !== null) {
    plainCss = formatFontFamilyList(plainList);
    plainName = plainList[0];
  }
  return {
    bgColor: normalizeColor4(s.bgColor !== undefined ? s.bgColor : (s.backgroundColor !== undefined ? s.backgroundColor : s.background), [0, 0, 0, 0]),
    color: normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR),
    borderColor: normalizeColor4(s.borderColor, [0, 0, 0, 1]),
    borderWidths,
    borderWidth,
    borderStyle,
    radius: normalizeRadius(s.radius !== undefined ? s.radius : s.borderRadius),
    // M992: raw declaration kept for box-relative resolution at paint time;
    // an explicit numeric/array `radius` wins over it (see
    // radiusRawFromStyleFields). Box extras supply it only when the style
    // itself does not declare one.
    radiusRaw: (() => {
      const own = radiusRawFromStyleFields(s);
      return own !== null ? own : radiusRawFromStyleFields(extras);
    })(),
    opacity: clamp01(finiteOr(s.opacity, 1)),
    zIndex: exactInt(s.zIndex, 0),
    display: enumFrom(s.display, DISPLAY_BY_NAME, DISPLAY.BLOCK),
    visibility: enumFrom(s.visibility, VISIBILITY_BY_NAME, VISIBILITY.VISIBLE),
    visibilityExplicit: s.visibility !== undefined && s.visibility !== null,
    overflowX: enumFrom(s.overflowX !== undefined ? s.overflowX : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    overflowY: enumFrom(s.overflowY !== undefined ? s.overflowY : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    transform,
    transformRef,
    shadowRef,
    // M700: static text-shadow layers — explicit style fields win, then a
    // grouped shadow side-table entry; absent/empty both mean [].
    textShadowRef: (() => {
      let fields = [];
      try {
        fields = normalizeTextShadowLayers(
          s.textShadowRef !== undefined ? s.textShadowRef
            : (s.textShadow !== undefined ? s.textShadow : s.textShadows),
        );
      } catch (_e) {
        fields = [];
      }
      if (fields.length === 0) {
        try {
          const grouped = resolveSideRef(sideTables, 'shadow', shadowRef);
          if (grouped && Array.isArray(grouped.textShadow)) {
            fields = normalizeTextShadowLayers(grouped.textShadow);
          }
        } catch (_e) {
          // keep explicit fields ([]) — hostile side tables degrade to none
        }
      }
      return fields;
    })(),
    gradRef: gradRef,
    backgroundLayers: boxFields.backgroundLayers,
    textGradient: boxFields.textGradient,
    bgImageResId,
    objectFit: boxFields.objectFit,
    objectPosition: boxFields.objectPosition,
    backdropBlur: boxFields.backdropBlur,
    flags: exactInt(s.flags, 0),
    fontSize,
    letterSpacing: finiteOr(s.letterSpacing, 0),
    fontFamilyStrId,
    lineHeight: parseLineHeightValue(s.lineHeight, fontSize),
    fontWeight: normalizeFontWeight(s.fontWeight),
    fontStyle: boxFields.fontStyle !== null ? boxFields.fontStyle : 'normal',
    fontFamily: sideInfo.name || plainName,
    fontFamilyList: sideInfo.list || plainList,
    fontFamilyCss: sideInfo.css || plainCss,
    clipPath: boxFields.clipPath,
    resolvedClipPath: boxFields.resolvedClipPath,
    clipBox: boxFields.clipBox,
    filter: boxFields.filter,
    backdropFilter: boxFields.backdropFilter,
    mixBlendMode: boxFields.mixBlendMode,
    isolation: boxFields.isolation,
    fontVariantNumeric: boxFields.fontVariantNumeric,
    animation: boxFields.animation,
    transition: boxFields.transition,
    backgroundClip: boxFields.backgroundClip,
    textFillColor: boxFields.textFillColor,
    textStroke: boxFields.textStroke,
    textOverflow: boxFields.textOverflow,
    textDecoration: boxFields.textDecoration,
    selectionStyle: boxFields.selectionStyle,
    transformOrigin: boxFields.transformOrigin,
    paddingWidths: normalizeSides4(
      s.paddingWidths !== undefined ? s.paddingWidths
        : (s.padding !== undefined ? s.padding : [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft]),
      ZERO4,
    ).map((v) => Math.max(0, v)),
    whiteSpace: boxFields.whiteSpace !== null ? boxFields.whiteSpace : enumKeyName(s.whiteSpace, WHITE_SPACE, 'normal'),
    wordBreak: boxFields.wordBreak !== null ? boxFields.wordBreak : 'normal',
    overflowWrap: boxFields.overflowWrap !== null ? boxFields.overflowWrap : 'normal',
    textAlign: enumKeyName(s.textAlign, TEXT_ALIGN, 'left'),
    textTransform: enumKeyName(s.textTransform, TEXT_TRANSFORM, 'none'),
    ...((s.animationPlayState !== undefined || s['animation-play-state'] !== undefined)
      ? { animationPlayState: s.animationPlayState !== undefined ? s.animationPlayState : s['animation-play-state'] }
      : {}),
    ...((s.animations !== undefined || (s.animationStyle && s.animationStyle.animations !== undefined))
      ? { animations: s.animations !== undefined ? s.animations : s.animationStyle.animations }
      : {}),
    ...((s.transitions !== undefined || (s.transitionStyle && s.transitionStyle.transitions !== undefined))
      ? { transitions: s.transitions !== undefined ? s.transitions : s.transitionStyle.transitions }
      : {}),
    // M747: carry a plain-style creation instant through normalization so the
    // runtime pause tracker can read it off the normalized (effective) style.
    ...((typeof s.animationCreatedAtMs === 'number' || typeof s.animationCreatedAtMs === 'string')
      ? { animationCreatedAtMs: s.animationCreatedAtMs }
      : {}),
    ...((typeof s.createdAtMs === 'number' || typeof s.createdAtMs === 'string')
      ? { createdAtMs: s.createdAtMs }
      : {}),
    ...((typeof s.animationStartAtMs === 'number' || typeof s.animationStartAtMs === 'string')
      ? { animationStartAtMs: s.animationStartAtMs }
      : {}),
  };
}


/** Pure: normalize a viewport descriptor; scroll offsets default to 0 and are subtracted from layout coords. */
export function normalizeViewport(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    width: Math.max(0, finiteOr(v.width, 0)),
    height: Math.max(0, finiteOr(v.height, 0)),
    scrollX: finiteOr(v.scrollX, 0),
    scrollY: finiteOr(v.scrollY, 0),
    dpr: finiteOr(v.dpr, 1),
  };
}


function normalizeShadowLayer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const out = {
      x: finiteOr(Number(raw[0]), 0),
      y: finiteOr(Number(raw[1]), 0),
      blur: Math.max(0, finiteOr(Number(raw[2]), 0)),
      spread: finiteOr(Number(raw[3]), 0),
      color: normalizeColor4(raw[4], [0, 0, 0, 0.5]),
    };
    if (raw.inset === true) out.inset = true;
    return out;
  }
  const out = {
    x: finiteOr(raw.x !== undefined ? raw.x : raw.offsetX, 0),
    y: finiteOr(raw.y !== undefined ? raw.y : raw.offsetY, 0),
    blur: Math.max(0, finiteOr(raw.blur !== undefined ? raw.blur : raw.blurRadius, 0)),
    spread: finiteOr(raw.spread, 0),
    color: normalizeColor4(raw.color, [0, 0, 0, 0.5]),
  };
  if (raw.inset === true) out.inset = true;
  return out;
}


function normalizeShadowLayers(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const layer of list) {
    const shadow = normalizeShadowLayer(layer);
    if (shadow) out.push(shadow);
  }
  return out;
}


/**
 * Normalize a shadow side-table entry into a list of layers. Accepts:
 *   - a flat numeric tuple `[x, y, blur, spread, color]`;
 *   - an array of layer objects;
 *   - a flat layer object `{ x, y, blur, spread, color }` / `{ offsetX, offsetY, ... }`;
 *   - a grouped entry `{ boxShadow: [layer...], textShadow: [layer...] }`.
 */
function normalizeShadows(raw) {
  return normalizeBoxShadows(raw);
}


// M992: box-shadow layers only. A grouped side-table entry
// (`{ boxShadow, textShadow }` — the resolver interns both lists under ONE
// handle) yields its `boxShadow` half verbatim (empty stays empty); the
// text-shadow half NEVER falls back into a box-shadow result. Ungrouped
// layer lists / flat layers / tuples keep the legacy treatment.
export function normalizeBoxShadows(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (ArrayBuffer.isView(raw)) {
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw[0] && typeof raw[0] === 'object' && !Array.isArray(raw[0])) {
      return normalizeShadowLayers(raw);
    }
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw.boxShadow)) {
    return normalizeShadowLayers(raw.boxShadow);
  }
  if (Array.isArray(raw.textShadow)) {
    return [];
  }
  if (raw.x === undefined && raw.y === undefined && raw.offsetX === undefined && raw.offsetY === undefined
    && raw.blur === undefined && raw.blurRadius === undefined && raw.spread === undefined && raw.color === undefined) {
    return [];
  }
  const single = normalizeShadowLayer(raw);
  return single ? [single] : [];
}


// M992: text-shadow layers only (the mirror of normalizeBoxShadows): a
// grouped entry yields its `textShadow` half; box layers never leak in.
function normalizeTextShadowsGrouped(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.textShadow)) {
    return normalizeTextShadowLayers(raw.textShadow);
  }
  if (Array.isArray(raw.boxShadow)) {
    return [];
  }
  return normalizeTextShadowLayers(raw);
}


function resolveBackgroundImage(ref, resourceMap, sideTables) {
  if (ref === null || ref === undefined) return null;
  const direct = resolveResource(resourceMap, ref);
  if (direct) return direct;
  if (typeof ref === 'object') return normalizeResource(ref, ref.resourceId !== undefined ? ref.resourceId : (ref.id !== undefined ? ref.id : null));
  const fromTable = resolveSideRef(sideTables, 'image', ref);
  if (fromTable === null || fromTable === undefined) return null;
  if (typeof fromTable === 'string') {
    const mapped = resolveResource(resourceMap, fromTable);
    if (mapped) return mapped;
    return { resourceId: fromTable, textureRef: 0, page: 0, uvRect: null, src: fromTable };
  }
  if (typeof fromTable === 'number' && Number.isFinite(fromTable)) {
    return { resourceId: ref, textureRef: Math.trunc(fromTable), page: Math.trunc(fromTable), uvRect: null, src: null };
  }
  if (typeof fromTable === 'object') {
    const resourceId = fromTable.src !== undefined ? fromTable.src : (fromTable.href !== undefined ? fromTable.href : (fromTable.url !== undefined ? fromTable.url : ref));
    return normalizeResource(fromTable, resourceId);
  }
  return null;
}


function normalizeResource(raw, key) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const page = Math.trunc(raw);
    return { resourceId: key, textureRef: page, page, uvRect: null, src: typeof key === 'string' ? key : null };
  }
  if (typeof raw === 'string') {
    return { resourceId: key, textureRef: 0, page: 0, uvRect: null, src: raw };
  }
  if (!raw || typeof raw !== 'object') return null;
  const textureRef = raw.textureRef !== undefined ? raw.textureRef : (raw.page !== undefined ? raw.page : (raw.atlasPage !== undefined ? raw.atlasPage : (raw.texPage !== undefined ? raw.texPage : (raw.texture !== undefined ? raw.texture : null))));
  const src = raw.src !== undefined ? raw.src : (raw.href !== undefined ? raw.href : (typeof key === 'string' ? key : null));
  if (textureRef === null && src === null) return null;
  const page = raw.page !== undefined ? exactInt(raw.page, 0) : (typeof textureRef === 'number' ? exactInt(textureRef, 0) : 0);
  return {
    resourceId: key,
    textureRef: textureRef === null ? 0 : textureRef,
    page,
    uvRect: normalizeUv(raw.uvRect !== undefined ? raw.uvRect : (raw.uvs !== undefined ? raw.uvs : raw.uv)),
    src,
    width: finiteOr(raw.width, null),
    height: finiteOr(raw.height, null),
    naturalWidth: finiteOr(raw.naturalWidth, null),
    naturalHeight: finiteOr(raw.naturalHeight, null),
  };
}


export function resolveResource(resourceMap, key) {
  if (!resourceMap || key === null || key === undefined) return null;
  if (key && typeof key === 'object') {
    const inner = key.resourceId !== undefined ? key.resourceId : (key.id !== undefined ? key.id : key.res);
    if (inner !== undefined) return resolveResource(resourceMap, inner);
    return normalizeResource(key, inner === undefined ? null : inner);
  }
  let raw;
  if (resourceMap instanceof Map) {
    if (resourceMap.has(key)) raw = resourceMap.get(key);
  } else if (Array.isArray(resourceMap) || ArrayBuffer.isView(resourceMap)) {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0) raw = resourceMap[key];
    else if (typeof key === 'string' && /^\d+$/.test(key)) raw = resourceMap[Number(key)];
  } else if (typeof resourceMap === 'object') {
    if (Object.prototype.hasOwnProperty.call(resourceMap, key)) raw = resourceMap[key];
    else if (typeof resourceMap.get === 'function') raw = resourceMap.get(key);
    else if (typeof key === 'string' && resourceMap.bySrc && Object.prototype.hasOwnProperty.call(resourceMap.bySrc, key)) raw = resourceMap.bySrc[key];
  }
  if (raw === undefined || raw === null) return null;
  return normalizeResource(raw, key);
}


const TEXT_PAINT_EPS = 0.01;


// M850/M1439: cut one normalized run's glyphs at a layout-space right edge (the ellipsized layout
// line's content right edge), mirroring M740's fit rule: the painted text is the longest prefix whose
// PEN width plus the U+2026 advance fits the edge. Pen positions come from consecutive glyph cell x
// differences, so the uniform per-glyph cell bearing padding (cell width = advance + 2*padding) never
// counts as advance and the fit matches layout's measured prefix. The trailing quad is the real
// U+2026 glyph resolved by `resolveEllipsis` (atlas UVs/page/color + pen advance measured from a
// synthetic "……" provider probe or from a U+2026 already in the run); when no real glyph is available
// (codePoint-less provider quads) the first cell-overflowing glyph is reused as a legacy UV proxy.
// `ellipsisText` (the layout-chosen M740 ellipsis text) pins the prefix when it is a literal prefix of
// the run. A run already ending in U+2026 keeps its glyphs (never a second ellipsis). When even the
// ellipsis alone does not fit, nothing paints. Untruncated runs pass through by reference.
export function truncateRunGlyphs(run, rightEdge, resolveEllipsis, ellipsisText) {
  if (!run || !Array.isArray(run.glyphs) || run.glyphs.length === 0 || !Number.isFinite(rightEdge)) {
    return { run, truncated: false };
  }
  const glyphs = run.glyphs;
  const chars = Array.from(typeof run.text === 'string' ? run.text : '');
  const anchor = glyphs[0].rect.x;
  const penOriginX = run.rect && Number.isFinite(run.rect.x) ? run.rect.x : anchor;
  const penOriginY = run.rect && Number.isFinite(run.rect.y) ? run.rect.y : glyphs[0].rect.y;
  // Pen advance of the first `count` glyphs relative to glyph 0's cell: consecutive cell x
  // differences cancel the uniform cell bearing (penOffsetX = -padding), so this equals the layout
  // pen position. For the full run the last cell edge is the only available estimate.
  const penRight = (count) => {
    if (count <= 0) return 0;
    if (count < glyphs.length) return glyphs[count].rect.x - anchor;
    const last = glyphs[glyphs.length - 1];
    return last.rect.x + last.rect.w - anchor;
  };
  let ellipsisResolved = false;
  let ellipsisInfo = null;
  const getEllipsis = () => {
    if (!ellipsisResolved) {
      ellipsisResolved = true;
      try {
        ellipsisInfo = typeof resolveEllipsis === 'function' ? resolveEllipsis() : null;
      } catch (_ellipsisError) {
        ellipsisInfo = null;
      }
    }
    return ellipsisInfo;
  };
  const ellipsisDescriptor = () => {
    const info = getEllipsis();
    if (!info || typeof info !== 'object') return null;
    let descriptor = null;
    if (info.alreadyPresent === true && info.glyph && info.glyph.rect) {
      const g = info.glyph;
      const index = Number.isInteger(info.index) ? info.index : -1;
      descriptor = {
        uvs: g.uvs,
        textureRef: g.textureRef,
        color: g.color,
        textFillColor: g.textFillColor,
        textStroke: g.textStroke,
        rect: {
          x: g.rect.x - (penOriginX + (index >= 0 ? penRight(index) : 0)),
          y: g.rect.y - penOriginY,
          w: g.rect.w,
          h: g.rect.h,
        },
        advance: info.advance,
      };
    } else if (info.rect && typeof info.rect === 'object') {
      descriptor = info;
    }
    if (!descriptor || !descriptor.rect) return null;
    const uvsOk = Array.isArray(descriptor.uvs) && descriptor.uvs.length === 4
      && descriptor.uvs.every((v) => Number.isFinite(v));
    const pageOk = typeof descriptor.textureRef === 'number' && Number.isFinite(descriptor.textureRef)
      && descriptor.textureRef >= 0;
    const advanceOk = typeof descriptor.advance === 'number' && Number.isFinite(descriptor.advance)
      && descriptor.advance > 0;
    if (!uvsOk || !pageOk || !advanceOk || !(descriptor.rect.w > 0) || !(descriptor.rect.h > 0)) return null;
    return descriptor;
  };

  // Provider already shaped an ellipsized line: keep the run's real glyphs by reference when the
  // U+2026 glyph ends within the edge (text ending in a literal ellipsis that still overflows falls
  // through to normal truncation below).
  if (glyphCodePointOf(glyphs[glyphs.length - 1]) === ELLIPSIS_CODE_POINT) {
    const info = getEllipsis();
    const existingAdvance = info && typeof info.advance === 'number' && Number.isFinite(info.advance) && info.advance > 0
      ? info.advance
      : null;
    if (existingAdvance === null) return { run, truncated: true };
    const penEnd = penOriginX + penRight(glyphs.length - 1) + existingAdvance;
    if (penEnd <= rightEdge + TEXT_PAINT_EPS) return { run, truncated: true };
  }

  // Pen-based overflow: the first glyph whose pen right passes the edge (cell bearing padding is not
  // advance, so a cell that pokes past the edge by its trailing padding does not truncate early).
  let overflowIndex = -1;
  for (let i = 0; i < glyphs.length; i += 1) {
    if (penOriginX + penRight(i + 1) > rightEdge + TEXT_PAINT_EPS) {
      overflowIndex = i;
      break;
    }
  }
  if (overflowIndex < 0) return { run, truncated: false };

  const descriptor = ellipsisDescriptor();
  let ellipsisAdvance = descriptor ? descriptor.advance : 0;
  let legacyGlyph = null;
  if (!descriptor) {
    // Legacy UV proxy when the provider exposes no glyph code points: first glyph whose padded cell
    // passes the edge (the M850 stub-provider contract).
    let legacyIndex = -1;
    for (let i = 0; i < glyphs.length; i += 1) {
      const rect = glyphs[i].rect;
      if (rect.x + rect.w > rightEdge + TEXT_PAINT_EPS) {
        legacyIndex = i;
        break;
      }
    }
    if (legacyIndex < 0) legacyIndex = overflowIndex;
    legacyGlyph = glyphs[legacyIndex] || glyphs[glyphs.length - 1];
    ellipsisAdvance = legacyGlyph.rect.w;
  }
  const fitsWith = (count) => penOriginX + penRight(count) + ellipsisAdvance <= rightEdge + TEXT_PAINT_EPS;
  if (!fitsWith(0)) {
    return { run: { ...run, glyphs: [], text: '', glyphCount: 0 }, truncated: true };
  }
  let prefixCount = 0;
  for (let k = 1; k <= glyphs.length; k += 1) {
    if (!fitsWith(k)) break;
    prefixCount = k;
  }
  // Layout's own ellipsisText (M740) pins the painted prefix when it is a literal prefix of this run.
  if (typeof ellipsisText === 'string' && ellipsisText.length > 0) {
    const layoutChars = Array.from(ellipsisText);
    if (layoutChars[layoutChars.length - 1] === ELLIPSIS_CHAR) {
      const layoutPrefix = layoutChars.slice(0, -1);
      let matches = layoutPrefix.length <= glyphs.length;
      for (let i = 0; matches && i < layoutPrefix.length; i += 1) {
        if (chars[i] !== layoutPrefix[i]) matches = false;
      }
      if (matches && fitsWith(layoutPrefix.length)) prefixCount = layoutPrefix.length;
    }
  }
  const ellipsisX = anchor + penRight(prefixCount);
  let appended;
  if (descriptor) {
    appended = {
      rect: {
        x: ellipsisX,
        y: Number.isFinite(descriptor.rect.y) ? penOriginY + descriptor.rect.y : glyphs[0].rect.y,
        w: descriptor.rect.w,
        h: descriptor.rect.h,
      },
      uvs: descriptor.uvs,
      textureRef: descriptor.textureRef,
      color: descriptor.color,
      textFillColor: descriptor.textFillColor,
      textStroke: descriptor.textStroke,
      textDecoration: undefined,
      codePoint: ELLIPSIS_CODE_POINT,
    };
  } else {
    appended = {
      rect: {
        x: ellipsisX,
        y: legacyGlyph.rect.y,
        w: legacyGlyph.rect.w,
        h: legacyGlyph.rect.h,
      },
      uvs: legacyGlyph.uvs,
      textureRef: legacyGlyph.textureRef,
      color: legacyGlyph.color,
      textFillColor: legacyGlyph.textFillColor,
      textStroke: legacyGlyph.textStroke,
      textDecoration: undefined,
    };
  }
  const outGlyphs = [...glyphs.slice(0, prefixCount), appended];
  return {
    run: {
      ...run,
      glyphs: outGlyphs,
      text: chars.slice(0, prefixCount).join('') + ELLIPSIS_CHAR,
      glyphCount: outGlyphs.length,
    },
    truncated: true,
  };
}


// M850: decoration geometry for one run. Returns layout-space bars
// `{ rect: {x,y,w,h}, line, style, thickness }` (blink paints nothing; wavy
// paints a basic zigzag band of alternating half-wavelength bars offset by
// one thickness — wave tessellation is a renderer refinement). The baseline sits at 80% of the
// glyph line height (the runtime metrics ascent/descent split); auto thickness is
// max(1px, 5% of font size) and the auto underline offset is 0.1em below the baseline.
export function textDecorationBars(record, glyphs, fontSize) {
  const bars = [];
  if (!record || !Array.isArray(record.lines) || !Array.isArray(glyphs) || glyphs.length === 0) return bars;
  const sizePx = typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const thickness = typeof record.thickness === 'number' && Number.isFinite(record.thickness) && record.thickness > 0
    ? record.thickness
    : Math.max(1, sizePx * 0.05);
  if (!(thickness > 0) || !Number.isFinite(thickness)) return bars;
  const styleName = TEXT_DECORATION_STYLES.includes(record.style) ? record.style : 'solid';
  const offset = typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null;
  const pushBar = (line, x, y, w) => {
    if (w > 0 && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w)) {
      bars.push({ rect: { x, y, w, h: thickness }, line, style: styleName, thickness });
    }
  };
  for (const line of record.lines) {
    if (line === 'blink') continue;
    const tops = glyphs.map((glyph) => {
      const lineHeight = glyph.rect.h;
      const ascent = lineHeight * 0.8;
      if (line === 'underline') return glyph.rect.y + ascent + (offset !== null ? offset : sizePx * 0.1);
      if (line === 'overline') return Math.max(glyph.rect.y, glyph.rect.y + Math.max(0, (lineHeight - sizePx) / 2) - (offset !== null ? offset : 0));
      // line-through sits at the x-height center; underline offset pushes it down (like underline).
      return Math.max(glyph.rect.y, glyph.rect.y + ascent - sizePx * 0.5 + (offset !== null ? offset : 0));
    });
    if (styleName === 'dotted') {
      glyphs.forEach((glyph, i) => {
        for (let x = glyph.rect.x; x < glyph.rect.x + glyph.rect.w - 1e-9; x += thickness * 2) {
          pushBar(line, x, tops[i], Math.min(thickness, glyph.rect.x + glyph.rect.w - x));
        }
      });
      continue;
    }
    const segments = [];
    glyphs.forEach((glyph, i) => {
      const top = tops[i];
      const seg = segments.length > 0 ? segments[segments.length - 1] : null;
      if (seg && Math.abs(seg.y - top) <= TEXT_PAINT_EPS && Math.abs(seg.h - glyph.rect.h) <= TEXT_PAINT_EPS) {
        seg.x1 = Math.max(seg.x1, glyph.rect.x + glyph.rect.w);
      } else {
        segments.push({ x0: glyph.rect.x, x1: glyph.rect.x + glyph.rect.w, y: top, h: glyph.rect.h });
      }
    });
    for (const seg of segments) {
      const width = seg.x1 - seg.x0;
      if (!(width > 0)) continue;
      if (styleName === 'dashed') {
        const dash = Math.max(thickness * 2, sizePx * 0.35);
        for (let x = seg.x0; x < seg.x1 - 1e-9; x += dash * 2) {
          pushBar(line, x, seg.y, Math.min(dash, seg.x1 - x));
        }
      } else if (styleName === 'double') {
        pushBar(line, seg.x0, seg.y, width);
        pushBar(line, seg.x0, seg.y + thickness * 2, width);
      } else if (styleName === 'wavy') {
        // M871: basic wavy band — per-wavelength segments alternate a small
        // vertical step (thickness) so the BOX bars zigzag around the line
        // axis instead of one flat solid bar. The wavelength scales with the
        // font size (1em), clamped to at least the bar thickness.
        const wavelength = Math.max(sizePx, thickness);
        const half = wavelength / 2;
        let segIndex = 0;
        for (let x = seg.x0; x < seg.x1 - 1e-9; x += half, segIndex += 1) {
          const row = segIndex % 2 === 0 ? seg.y : seg.y + thickness;
          pushBar(line, x, row, Math.min(half, seg.x1 - x));
        }
      } else {
        pushBar(line, seg.x0, seg.y, width);
      }
    }
  }
  return bars;
}


// M850: resolve the decoration record for one paint level. An explicitly carried raw value
// (glyph/run) wins outright (normalizing to null = declared none, no fallback); otherwise
// the style's normalized record, otherwise the inherited ancestor record.
const NONE_DECORATION = Object.freeze({ lines: Object.freeze([]) });


export function resolveDecorationForPaint(rawValue, styleRecord, fontSize, rootFontSize, fallbackColor, inheritedRecord) {
  try {
    if (rawValue !== undefined) {
      return normalizeTextDecoration(rawValue, { fontSize, rootFontSize, currentColor: fallbackColor }) || NONE_DECORATION;
    }
    const fromStyle = cloneTextDecoration(styleRecord);
    if (fromStyle) {
      const meta = decorationMetaOf(fromStyle);
      if (!meta || !Array.isArray(meta.originColor)) {
        return withDecorationMeta(fromStyle, { ...(meta || {}), originColor: Array.isArray(fallbackColor) ? fallbackColor.slice(0, 4) : null });
      }
      return fromStyle;
    }
  } catch (_e) {
    return cloneTextDecoration(inheritedRecord);
  }
  return cloneTextDecoration(inheritedRecord);
}


function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}


// M850: raw `text-decoration` declaration value carried by a glyph/run record (shorthand
// string, pre-shaped record, or longhand fields ride along on the record itself).
// Returns undefined when the record declares nothing (fall through to the style record).
function textDecorationSourceValue(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  try {
    if (raw.textDecoration !== undefined && raw.textDecoration !== null) return raw.textDecoration;
    if (raw['text-decoration'] !== undefined && raw['text-decoration'] !== null) return raw['text-decoration'];
    if (Array.isArray(raw.lines) && raw.lines.length > 0) return raw;
    if (raw.textDecorationLine !== undefined || raw['text-decoration-line'] !== undefined
      || raw.textDecorationStyle !== undefined || raw['text-decoration-style'] !== undefined
      || raw.textDecorationColor !== undefined || raw['text-decoration-color'] !== undefined
      || raw.textDecorationThickness !== undefined || raw['text-decoration-thickness'] !== undefined
      || raw.textUnderlineOffset !== undefined || raw['text-underline-offset'] !== undefined) {
      return raw;
    }
  } catch (_e) {
    return undefined;
  }
  return undefined;
}


function selectionFlagOf(raw) {
  // M871: carry the declared selected flag onto the normalized glyph so the
  // text paint can split runs into highlight segments; undefined = undeclared.
  // A range-shaped `selection` (array/range record) yields no flag here — it
  // is applied as a run/node range, never as a per-glyph truth.
  return selectionFlagValue(raw);
}


function normalizeGlyph(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let rect = normalizeRect(raw.rect);
  if (!rect) {
    const x = raw.x !== undefined ? raw.x : raw.left;
    const y = raw.y !== undefined ? raw.y : raw.top;
    const w = raw.width !== undefined ? raw.width : raw.w;
    const h = raw.height !== undefined ? raw.height : raw.h;
    rect = normalizeRect([x, y, w, h]);
  }
  if (!rect || rect.w <= 0 || rect.h <= 0) return null;
  // M514 emitGlyphQuads quads expose { u0, v0, u1, v1, pageIndex } (pageIndex non-enumerable) with no `uvs`/`rect`.
  const uvRaw = firstDefinedValue([raw.uvs, raw.glyphUvs, raw.uvRect, raw.uv]);
  let uvs = uvRaw !== null ? normalizeUv(uvRaw) : null;
  if (!uvs && raw.u0 !== undefined) uvs = normalizeUv([raw.u0, raw.v0, raw.u1, raw.v1]);
  const textureRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  // M1439: preserve the glyph's code point (M514 quads carry non-enumerable `codePoint`, legacy
  // records may use `cp` / `char` / `charCode`) so paint can recognize a real U+2026 glyph.
  const rawCodePoint = raw.codePoint !== undefined ? raw.codePoint : raw.cp;
  const codePoint = typeof rawCodePoint === 'number' && Number.isFinite(rawCodePoint)
    ? rawCodePoint
    : (typeof rawCodePoint === 'string' && rawCodePoint.length > 0 && Number.isFinite(Number(rawCodePoint))
      ? Number(rawCodePoint)
      : undefined);
  const char = typeof raw.char === 'string' && raw.char.length > 0 ? raw.char : undefined;
  const charCode = typeof raw.charCode === 'number' && Number.isFinite(raw.charCode) ? raw.charCode : undefined;
  return {
    rect,
    uvs,
    textureRef,
    color: normalizeColor4(raw.color, null),
    textFillColor: normalizeTextFillColor(raw.textFillColor),
    textStroke: normalizeTextStrokeRecord(raw.textStroke),
    // M850: raw decoration declaration (shorthand/record/longhand fields), resolved at
    // paint time against the effective font size; undefined = not declared on this glyph.
    textDecoration: textDecorationSourceValue(raw),
    // M871: declared selected flag (undefined when the glyph declares nothing).
    selection: selectionFlagOf(raw),
    ...(codePoint !== undefined ? { codePoint } : null),
    ...(char !== undefined ? { char } : null),
    ...(charCode !== undefined ? { charCode } : null),
  };
}


function boundsOfGlyphs(glyphs) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const g of glyphs) {
    minX = Math.min(minX, g.rect.x);
    minY = Math.min(minY, g.rect.y);
    maxX = Math.max(maxX, g.rect.x + g.rect.w);
    maxY = Math.max(maxY, g.rect.y + g.rect.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}


function looksLikeGlyphEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.text !== undefined || value.glyphs !== undefined || value.runs !== undefined) return false;
  if (value.textContent !== undefined) return false;
  return value.rect !== undefined || value.x !== undefined || value.uvs !== undefined || value.glyphUvs !== undefined
    || value.uv !== undefined || value.u0 !== undefined || value.page !== undefined || value.pageIndex !== undefined;
}


// Converts an M514 `layoutText(options)` result (`{ lines: [{ y, height, glyphs: [{ x, advancePx }] }], rect }`)
// into normalized runs positioned relative to the layout box origin. Only glyphs carrying explicit atlas UVs
// plus a texture page become paintable GLYPH items; visible glyphs without them fail closed.
export function glyphCodePointOf(g) {
  if (g.codePoint !== undefined && g.codePoint !== null) return g.codePoint;
  if (typeof g.char === 'string' && g.char.length > 0) return g.char.codePointAt(0);
  return undefined;
}


function isWhitespaceCodePoint(cp) {
  return cp === 9 || cp === 10 || cp === 13 || cp === 32 || cp === 0xa0;
}


function textRunsFromLayoutLines(node, raw, fallbackRect) {
  const lines = raw.lines;
  const originX = fallbackRect ? fallbackRect.x : 0;
  const originY = fallbackRect ? fallbackRect.y : 0;
  const rawRect = raw.rect && typeof raw.rect === 'object' ? raw.rect : null;
  const rawWidth = finiteOr(raw.width, rawRect ? finiteOr(rawRect.width, 0) : 0);
  const rawHeight = finiteOr(raw.height, rawRect ? finiteOr(rawRect.height, 0) : 0);
  const boxWidth = fallbackRect && fallbackRect.w > 0 ? fallbackRect.w : rawWidth;
  const boxHeight = fallbackRect && fallbackRect.h > 0 ? fallbackRect.h : rawHeight;
  const rawPageRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  const glyphs = [];
  let unpaintable = 0;
  // M871: collect every line's selection declaration so it survives the
  // flattening into the single returned run: per-glyph flags ride on the
  // normalized glyphs verbatim (see below), while a line-level range is
  // re-based by the number of *surviving* glyphs already flattened (the
  // range indices count paintable glyphs of that line, preceding lines in
  // flattened order) and later lines' ranges are shifted forward likewise.
  const lineRanges = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object' || !Array.isArray(line.glyphs)) continue;
    const lineY = finiteOr(line.y, finiteOr(line.lineTop, 0));
    const lineHeight = Math.max(0, finiteOr(line.height, boxHeight));
    const linePageRef = firstDefinedValue([line.textureRef, line.page, line.atlasPage, line.texPage, line.pageIndex, rawPageRef]);
    const lineSelection = selectionRangeFromValue(line.selectionRange ?? line.selectedRange ?? line.selection);
    const lineBase = glyphs.length;
    let lineSurvivors = 0;
    for (const g of line.glyphs) {
      if (!g || typeof g !== 'object') continue;
      if (g.hidden === true || g.collapsed === true) continue;
      const cp = glyphCodePointOf(g);
      if (cp === 10 || cp === 13) continue;
      const gx = finiteOr(g.x !== undefined ? g.x : g.penX, 0);
      const advance = g.advancePx !== undefined ? g.advancePx : (g.advance !== undefined ? g.advance : g.w);
      const w = finiteOr(advance, 0);
      if (!(w > 0) || !(lineHeight > 0)) continue;
      const explicitUvs = firstDefinedValue([g.uvs, g.glyphUvs, g.uvRect, g.uv])
        ?? (g.u0 !== undefined ? [g.u0, g.v0, g.u1, g.v1] : undefined);
      const pageRef = firstDefinedValue([g.textureRef, g.page, g.atlasPage, g.texPage, g.pageIndex, linePageRef]);
      // M871: carry the glyph's declared selection flag through normalization
      // (scalar flag only — a range-shaped `selection` resolves as the
      // line/run range, never as a whole-glyph/per-glyph truth).
      const glyphFlag = selectionInfoOf(g).flag;
      const normalized = normalizeGlyph({
        rect: [originX + gx, originY + lineY, w, lineHeight],
        uvs: explicitUvs,
        textureRef: pageRef,
        color: g.color,
        ...(cp !== undefined ? { codePoint: cp } : null),
        ...(typeof g.char === 'string' && g.char.length > 0 ? { char: g.char } : null),
        ...(glyphFlag !== undefined ? { selected: glyphFlag } : null),
      });
      if (!normalized) continue;
      const hasUvs = Array.isArray(normalized.uvs) && normalized.uvs.length === 4;
      const hasPage = typeof normalized.textureRef === 'number' && Number.isFinite(normalized.textureRef) && normalized.textureRef >= 0;
      if (hasUvs && hasPage) {
        glyphs.push(normalized);
        lineSurvivors += 1;
      } else if (cp === undefined || !isWhitespaceCodePoint(cp)) {
        unpaintable += 1;
      }
    }
    if (lineSelection) {
      lineRanges.push({
        start: lineBase + lineSelection.start,
        end: lineBase + lineSelection.end,
      });
    }
  }
  if (unpaintable > 0) {
    throw createGlyphsUnavailableError(`${unpaintable} visible text glyph(s) have no explicit atlas UVs/texture page; supply emitGlyphQuads with a glyph atlas or explicit UV/page glyphs`);
  }
  if (glyphs.length === 0) return [];
  const text = typeof raw.visualText === 'string'
    ? raw.visualText
    : (typeof raw.text === 'string' ? raw.text : (typeof node.textContent === 'string' ? node.textContent : ''));
  const bounds = boundsOfGlyphs(glyphs);
  const width = boxWidth > 0 ? boxWidth : (bounds ? bounds.w : 1);
  const height = boxHeight > 0 ? boxHeight : (bounds ? bounds.h : 1);
  const resultSelection = runSelectionFields(raw);
  // M871: a multi-line result has no single run range — carry every line's
  // re-based range so paint can resolve them all against the flattened glyphs.
  // A top-level range still applies as-is; per-glyph flags (any declared)
  // win over all ranges at paint time, mirroring the `runs` path.
  const selectionRanges = lineRanges.length > 0
    ? [...(resultSelection.selectionRange ? [resultSelection.selectionRange] : []), ...lineRanges]
    : null;
  return [{
    text,
    rect: { x: originX, y: originY, w: width, h: height },
    glyphs,
    glyphCount: glyphs.length,
    color: normalizeColor4(raw.color, null),
    textureRef: rawPageRef,
    textFillColor: normalizeTextFillColor(raw.textFillColor),
    textStroke: normalizeTextStrokeRecord(raw.textStroke),
    // M850: raw decoration declaration at the lines-result level.
    textDecoration: textDecorationSourceValue(raw),
    // M871: run-level selection range / flag at the lines-result level.
    ...resultSelection,
    ...(selectionRanges ? { selectionRanges } : null),
  }];
}


// M871: the run-level selection declaration for one raw run record, in the
// normalized shape paint resolves: the parsed range when one is declared
// (via `selectionRange` / `selectedRange` / a range-valued `selection`), else
// the declared scalar `selection` flag. A range `selection` must never be
// re-stamped as a `selection: true` run flag (that would select the whole run).
function runSelectionFields(raw) {
  const info = selectionInfoOf(raw);
  return {
    ...(info.range ? { selectionRange: info.range } : null),
    ...(info.flag !== undefined ? { selection: info.flag } : null),
  };
}


export function normalizeTextRuns(node, raw, fallbackRect) {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.lines)) {
    return textRunsFromLayoutLines(node, raw, fallbackRect);
  }
  let container;
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw.every((entry) => looksLikeGlyphEntry(entry))) {
      container = { runs: [{ glyphs: raw }] };
    } else {
      container = { runs: raw };
    }
  } else if (typeof raw === 'string') {
    container = { runs: [{ text: raw }] };
  } else if (typeof raw === 'object') {
    if (Array.isArray(raw.runs)) container = raw;
    else if (Array.isArray(raw.glyphs)) container = { runs: [raw] };
    else container = { runs: [raw] };
  } else {
    return [];
  }
  const runs = [];
  for (const rawRun of container.runs) {
    let run = rawRun;
    if (typeof rawRun === 'string') run = { text: rawRun };
    if (!run || typeof run !== 'object') continue;
    const glyphs = [];
    if (Array.isArray(run.glyphs)) {
      for (const rawGlyph of run.glyphs) {
        const g = normalizeGlyph(rawGlyph);
        if (g) glyphs.push(g);
      }
    }
    const text = typeof run.text === 'string' ? run.text : (typeof node.textContent === 'string' ? node.textContent : '');
    const rect = normalizeRect(run.rect) || boundsOfGlyphs(glyphs) || fallbackRect;
    if (!rect) continue;
    if (rect.w <= 0 || rect.h <= 0) continue;
    if (!text && glyphs.length === 0) continue;
    let glyphCount;
    if (Number.isInteger(run.glyphCount) && run.glyphCount >= 0) glyphCount = run.glyphCount;
    else if (glyphs.length > 0) glyphCount = glyphs.length;
    else glyphCount = codePointLength(text);
    const textureRef = firstDefinedValue([run.textureRef, run.page, run.atlasPage, run.texPage, run.pageIndex]);
    runs.push({
      text,
      rect,
      glyphs,
      glyphCount,
      color: normalizeColor4(run.color, null),
      textureRef,
      textFillColor: normalizeTextFillColor(run.textFillColor),
      textStroke: normalizeTextStrokeRecord(run.textStroke),
      // M850: raw decoration declaration at the run level (resolved at paint time).
      textDecoration: textDecorationSourceValue(run),
      // M871: run-level selection range / flag (resolved at paint time against
      // the run's glyphs; per-glyph flags win when any glyph declares one).
      // A provider-supplied `selectionRanges` list is re-normalized verbatim.
      ...runSelectionFields(run),
      ...(Array.isArray(run.selectionRanges)
        ? { selectionRanges: run.selectionRanges.map((entry) => selectionRangeFromValue(entry)).filter(Boolean) }
        : null),
    });
  }
  return runs;
}
