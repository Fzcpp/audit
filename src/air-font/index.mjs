/**
 * air-font 模块统一入口：canonical fs_* 适配器 + 字体整形桥接 + 文本排版断行 + 字形图集打包。
 * 纯 JS ESM，浏览器 / 微信小游戏 / Node 通用。
 */

export {
  FONT_CORE_NAMESPACE,
  FONT_CORE_ABI_VERSION,
  FONT_CORE_CAPABILITY,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_REQUIRED_FUNCTIONS,
  FONT_CORE_REQUIRED_EXPORTS,
  FONT_CORE_PARSE_STATUS,
  FONT_CORE_GLYPH_BBOX_STATUS,
  FONT_CORE_SHAPING,
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
  resolveFontCoreAdapter,
  isFontCoreAdapter,
} from './font-core-adapter.mjs';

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
