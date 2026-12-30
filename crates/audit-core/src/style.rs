//! Style namespace (`air_style_*`, 15 exports by default and under
//! `abi-v2`; 20 under Cargo feature `abi-v3` and `abi-v4`, which also enables
//! the style kernel's `content-info` feature: 17 abi-v3 + 3
//! `air_style_content_*` exports; 33 under Cargo feature `abi-v5`, which also
//! enables the style kernel's `selector-parse` and `selector-query` features:
//! 20 + 8 `air_style_selector_*` + 5 `air_style_selector_query_*` exports)
//! linked from `audit-style-kernel` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-style-kernel/src/abi.rs` (standalone
//! ABI v1, 0 imports, 15 function exports + `memory` / `__data_end` /
//! `__heap_base`; Cargo feature `abi-v3` adds the 2 handoff-producer exports
//! `air_style_publish_segments` / `air_style_segment_id`, the
//! `content-info` feature adds the 3 M252 content-info exports
//! `air_style_content_count` / `air_style_content_ptr` /
//! `air_style_content_len`, `selector-parse` adds the 8 `air_style_selector_*`
//! exports and `selector-query` (implies `selector-parse`) adds the 5
//! `air_style_selector_query_*` exports). The kernel's `core_embed` module is
//! re-exported here; [`init`] and [`force_link`] retain every active C ABI
//! export through LTO and wasm section GC.

pub use audit_style_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_STYLE;

/// The 15 `air_style_*` exports that the unified core preserves verbatim
/// under core ABI v1 and v2. The style kernel's default-off `content-info`
/// feature (M252) adds 3 content-info exports to the standalone crate and is
/// enabled only by the core `abi-v3` profile (M289), so the v1/v2 style
/// surface stays 15 `air_style_*` functions.
#[cfg(not(feature = "abi-v3"))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_style_abi_version",
    "air_style_errors_ptr",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_node_count",
    "air_style_recomputed_count",
    "air_style_register_rules",
    "air_style_resolve",
    "air_style_session_free",
    "air_style_session_new",
    "air_style_set_tree",
    "air_style_side_bytes_len",
    "air_style_side_bytes_ptr",
    "air_style_side_row_count",
    "air_style_styles_ptr",
];

/// The 20 `air_style_*` exports under core ABI v3 and v4: the 15 v1 exports
/// plus the M245 handoff-producer exports `air_style_publish_segments` /
/// `air_style_segment_id` and the M252/M289 content-info exports
/// `air_style_content_count` / `air_style_content_len` /
/// `air_style_content_ptr` (SCT1 table accessors; the trio is a tolerated
/// optional additive group in the v3 strict gates, see ABI.md §11.12, and
/// required in the exact v4 surface).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v5")))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_style_abi_version",
    "air_style_content_count",
    "air_style_content_len",
    "air_style_content_ptr",
    "air_style_errors_ptr",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_node_count",
    "air_style_publish_segments",
    "air_style_recomputed_count",
    "air_style_register_rules",
    "air_style_resolve",
    "air_style_segment_id",
    "air_style_session_free",
    "air_style_session_new",
    "air_style_set_tree",
    "air_style_side_bytes_len",
    "air_style_side_bytes_ptr",
    "air_style_side_row_count",
    "air_style_styles_ptr",
];

/// The 33 `air_style_*` exports under core ABI v5: the 20 v4 exports plus
/// the 8 M392 `selector-parse` VNODE-1a parser exports
/// (`air_style_selector_abi_version`, `air_style_selector_parse`,
/// `air_style_selector_program_ptr` / `_len`, `air_style_selector_error_code`
/// / `_position` / `_message_ptr` / `_message_len`) and the 5 M432
/// `selector-query` VNODE-1b exports
/// (`air_style_selector_query_abi_version`,
/// `air_style_selector_query_program_ensure`, `air_style_selector_query`,
/// `air_style_selector_query_result_count`,
/// `air_style_selector_query_result_ptr`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "air_style_abi_version",
    "air_style_content_count",
    "air_style_content_len",
    "air_style_content_ptr",
    "air_style_errors_ptr",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_node_count",
    "air_style_publish_segments",
    "air_style_recomputed_count",
    "air_style_register_rules",
    "air_style_resolve",
    "air_style_segment_id",
    "air_style_selector_abi_version",
    "air_style_selector_error_code",
    "air_style_selector_error_message_len",
    "air_style_selector_error_message_ptr",
    "air_style_selector_error_position",
    "air_style_selector_parse",
    "air_style_selector_program_len",
    "air_style_selector_program_ptr",
    "air_style_selector_query",
    "air_style_selector_query_abi_version",
    "air_style_selector_query_program_ensure",
    "air_style_selector_query_result_count",
    "air_style_selector_query_result_ptr",
    "air_style_session_free",
    "air_style_session_new",
    "air_style_set_tree",
    "air_style_side_bytes_len",
    "air_style_side_bytes_ptr",
    "air_style_side_row_count",
    "air_style_styles_ptr",
];

/// Core ABI v5 feature capability bit for the 8 additive `air_style_selector_*`
/// exports (bit 19, `CAP_STYLE_SELECTOR_PARSE` 0x80000).
#[cfg(feature = "abi-v5")]
pub const SELECTOR_PARSE_CAPABILITY_BIT: u32 = crate::CAP_STYLE_SELECTOR_PARSE;

/// Core ABI v5 feature capability bit for the 5 additive
/// `air_style_selector_query_*` exports (bit 25, `CAP_STYLE_SELECTOR_QUERY`
/// 0x2000000).
#[cfg(feature = "abi-v5")]
pub const SELECTOR_QUERY_CAPABILITY_BIT: u32 = crate::CAP_STYLE_SELECTOR_QUERY;

/// Retain every `air_style_*` C ABI export in the unified core artifact.
///
/// Delegates to [`core_embed::force_link`]; idempotent.
pub fn force_link() {
    core_embed::force_link()
}

/// Initialize the embedded style kernel thread-local state.
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() {
    core_embed::init()
}
