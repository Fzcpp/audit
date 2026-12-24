export {
  FontMetricsAuthority,
  FontAuthorityError,
  createFontMetricsAuthority,
  DEFAULT_METRIC_ALGO_VERSION,
  DEFAULT_TOLERANCE_PX,
  REJECT_REASONS,
  decodeRfa1Snapshot,
  decodeFbm1Snapshot,
} from './authority.mjs';

export {
  FNV1A32_OFFSET_BASIS,
  FNV1A32_PRIME,
  fnv1a32,
  fnv1a32Hex,
  toHex32,
  computeFontFingerprint,
  computeTableFingerprint,
  listSfntTables,
  hasLigaFeature,
  hashValuesEqual,
} from './fingerprint.mjs';

export {
  normalizeSnapshot,
  normalizeFontKerningMode,
  kerningEnabledFromMode,
  parseLetterSpacingPx,
  SnapshotDecodeError,
  RFA1_MAGIC,
  RFA1_VERSION,
  RFA1_HEADER_BYTES,
  FBM_MAGIC,
  FBM_VERSION,
  FBM_HEADER_BYTES,
  FBM_MEASURE_RULE_GLYPH0_PLUS_KERN,
  FBM_SECTION,
} from './snapshots.mjs';

export {
  L1_ROUTE,
  L2_FALLBACK_ROUTE,
  BROWSER_CANVAS_FALLBACK_ROUTE,
  SHAPE_ROUTE_REASONS,
  resolveShapingRoute,
  isCombiningMarkCodePoint,
  isComplexScriptCodePoint,
  isVariationSelectorCodePoint,
} from './routing.mjs';
