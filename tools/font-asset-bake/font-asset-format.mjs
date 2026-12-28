/**
 * FAF1 FontAsset codec — build-time re-export wrapper (M1481).
 *
 * The canonical pure-JS implementation now lives in the runtime module
 * `../../src/air-font/font-asset.mjs` (pure ESM, zero node: imports) so
 * browser/wx runtime code can consume the FAF1 format without importing a
 * tools/ path (INV-18). This tools/ entry point is kept as a thin explicit
 * re-export so existing build-time baker and test importers keep working
 * unmodified with identical references and byte-for-byte behavior.
 */

export {
  FONT_ASSET_MAGIC,
  FONT_ASSET_VERSION,
  FONT_ASSET_HEADER_BYTES,
  FONT_ASSET_FLAG_HAS_XHEIGHT,
  FONT_ASSET_FLAG_HAS_KERN,
  FONT_ASSET_FLAG_HAS_COVERAGE,
  FONT_ASSET_ADVANCE_MODE_CODEPOINT,
  FONT_ASSET_KERN_RECORD_BYTES,
  FONT_ASSET_INTERVAL_BYTES,
  fnv1a32Bytes,
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
} from '../../src/air-font/font-asset.mjs';
