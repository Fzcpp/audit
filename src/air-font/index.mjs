/**
 * air-font 模块统一入口：字体整形桥接 + 文本排版断行 + 字形图集打包。
 * 纯 JS ESM，浏览器 / 微信小游戏 / Node 通用。
 */

export {
  DEFAULT_METRICS_CACHE_LIMIT,
  FONT_SHAPER_REQUIRED_EXPORTS,
  FONT_SHAPER_REQUIRED_FUNCTIONS,
  FONT_SHAPER_ERROR,
  SHAPING_OK,
  SHAPING_UNSUPPORTED_LIGATURE,
  SHAPING_UNSUPPORTED_CONTEXTUAL,
  FontShaperError,
  AirFontShaper,
  FontShaper,
  shapingReasonForCode,
  validateFontShaperExports,
  createFontShaper,
  createFontShaperAsync,
  createFontMetricsProvider,
} from './font-shaper.mjs';

export {
  LINE_BREAK_PROHIBIT_START,
  LINE_BREAK_PROHIBIT_END,
  FONT_VARIANT_NUMERIC_KEYWORDS,
  isCjkCodePoint,
  segmentFallbackRuns,
  isProhibitLineStart,
  isProhibitLineEnd,
  applyTextTransform,
  layoutText,
  chUnitAdvancePx,
  chLengthToPx,
  tabularNumericAdvancePx,
  isTabularNumeric,
  parseFontVariantNumericKeywords,
  fontNumericFeatureTag,
  fontVariantNumericFeatureSettings,
} from './text-layout.mjs';

export {
  ATLAS_FORMAT_BYTES_PER_PIXEL,
  ATLAS_ADD_ERROR,
  ATLAS_DEFAULTS,
  createGlyphAtlas,
  emitGlyphQuads,
  normalizeTextStrokeInput,
} from './glyph-atlas.mjs';
