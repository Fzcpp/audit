//! Canonical audit font metrics authority and FAF1 v2 codec (M139 / M112 §3.5).
//!
//! - [`FaceMetrics`] is the single metrics model: font identity
//!   (`font_hash`, `face_index`, `metric_algo_version`), font units
//!   (`units_per_em`, ascender/descender/lineGap/xHeight, sparse advance table,
//!   kern pairs), coverage/prohibit intervals, shaping flags and coverage source.
//! - Pixel values are always derived through [`units_to_px`] in the pinned
//!   operation order `f32(units) * f32(size) / f32(upem)` (multiply, then
//!   divide). The same order applies to advances, kerning and face metrics.
//! - [`encode_faf1_v2`] / [`decode_faf1_v2`] implement the strict 128-byte
//!   header FAF1 v2 wire format; [`decode_faf1_v2_with_identity`] additionally
//!   binds `(fontHash, faceIndex, metricAlgoVersion)` to a cache key.
//! - [`decode_faf1_v1`] is a read-only legacy adapter for migration tests.
//!
//! The crate has no dependencies and is wasm32-compatible.

mod error;
mod faf1_v2;
mod legacy_v1;
mod model;
mod wire;

pub use error::FontMetricsError;
pub use faf1_v2::{decode_faf1_v2, decode_faf1_v2_with_identity, encode_faf1_v2};
pub use legacy_v1::{decode_faf1_v1, LegacyFontAssetV1, LegacyKernEntry};
pub use model::{
    advance_px, kern_px, metric_px, units_to_px, CodePointRange, FaceMetrics, KernPairUnits,
    MetricsIdentity, COVERAGE_SOURCE_ADVANCE_TABLE, COVERAGE_SOURCE_CMAP_PROBE,
    COVERAGE_SOURCE_EXPLICIT, COVERAGE_SOURCE_NONE, FAF1_ADVANCE_MODE_CODEPOINT,
    FAF1_FLAG_HAS_COVERAGE, FAF1_FLAG_HAS_KERN, FAF1_FLAG_HAS_XHEIGHT, FAF1_HEADER_BYTES,
    FAF1_INTERVAL_BYTES, FAF1_KERN_RECORD_BYTES, FAF1_KNOWN_FLAGS, FAF1_MAGIC, FAF1_MAX_CODE_POINT,
    FAF1_SURROGATE_END, FAF1_SURROGATE_START, FAF1_VERSION_V1, FAF1_VERSION_V2,
    FAF1_XHEIGHT_SENTINEL_BITS, METRIC_ALGO_VERSION, SHAPING_FLAGS_KNOWN, SHAPING_FLAG_GPOS_KERN,
    SHAPING_FLAG_GSUB_CONTEXTUAL, SHAPING_FLAG_GSUB_LIGA, SHAPING_FLAG_KERN_TABLE,
};

/// FNV-1a 32-bit over a byte slice (FAF1 v1 payload checksum and helper for
/// callers mirroring the v2 checksum with zeroed checksum bytes).
pub fn fnv1a32_bytes(bytes: &[u8]) -> u32 {
    wire::fnv1a32_bytes(bytes)
}
