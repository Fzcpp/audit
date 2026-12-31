//! Style namespace (`air_style_*`, 15 exports by default and under
//! `abi-v2`; 20 under Cargo feature `abi-v3` and `abi-v4`, which also enables
//! the style kernel's `content-info` feature: 17 abi-v3 + 3
//! `air_style_content_*` exports; 77 under Cargo feature `abi-v5`, which also
//! enables the style kernel's `selector-parse`, `selector-query`,
//! `values-parse`, `values-parse-ext`, `inline-parse`, `inline-parse-ext`,
//! `clip-geometry-box` and `computed-extras` features: 20 + 8
//! `air_style_selector_*` + 5 `air_style_selector_query_*` + 11
//! `air_style_value_*` + 9 `air_style_value_parse_*` ext + 11
//! `air_style_inline_*` + 3 `air_style_inline_serialize_*` + 2
//! `air_style_clip_refbox_map_*` + 8 `air_style_extras_*` /
//! `air_style_custom_props_*` exports)
//! linked from `audit-style-kernel` as an `rlib` dependency.
//!
//! M545: the style kernel's `#[no_mangle]` test probe
//! `air_style_clip_parse_box_kind` is gated on its own probe-only feature
//! `clip-parse-box-probe` (implies `clip-geometry-box`), which the core
//! `abi-v5` profile does NOT enable: the probe symbol is not compiled into
//! the unified core, so the linked dist-v5 artifact drops it cleanly while the
//! standalone `dist-clip-geometry-box` profile (built with
//! `--features clip-parse-box-probe`) keeps its original 21 exports.
//!
//! Export contract source: `crates/audit-style-kernel/src/abi.rs` (standalone
//! ABI v1, 0 imports, 15 function exports + `memory` / `__data_end` /
//! `__heap_base`; Cargo feature `abi-v3` adds the 2 handoff-producer exports
//! `air_style_publish_segments` / `air_style_segment_id`, the
//! `content-info` feature adds the 3 M252 content-info exports
//! `air_style_content_count` / `air_style_content_ptr` /
//! `air_style_content_len`, `selector-parse` adds the 8 `air_style_selector_*`
//! exports, `selector-query` (implies `selector-parse`) adds the 5
//! `air_style_selector_query_*` exports, `values-parse` (M489) adds the 11
//! `air_style_value_*` exports, `values-parse-ext` (M537) adds the 9
//! `air_style_value_parse_*` ext exports, `inline-parse` (M501) adds the 11
//! `air_style_inline_*` exports, `inline-parse-ext` (M537) adds the 3
//! `air_style_inline_serialize_*` exports and `clip-geometry-box`
//! (M514/M519) adds the 2 per-node clip reference-box map exports
//! `air_style_clip_refbox_map_ptr` / `air_style_clip_refbox_map_len`). The
//! kernel's `core_embed` module is re-exported here; [`init`] and
//! [`force_link`] retain every active C ABI export through LTO and wasm
//! section GC.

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

/// The 77 `air_style_*` exports under core ABI v5: the 20 v4 exports plus
/// the 8 M392 `selector-parse` VNODE-1a parser exports
/// (`air_style_selector_abi_version`, `air_style_selector_parse`,
/// `air_style_selector_program_ptr` / `_len`, `air_style_selector_error_code`
/// / `_position` / `_message_ptr` / `_message_len`), the 5 M432
/// `selector-query` VNODE-1b exports
/// (`air_style_selector_query_abi_version`,
/// `air_style_selector_query_program_ensure`, `air_style_selector_query`,
/// `air_style_selector_query_result_count`,
/// `air_style_selector_query_result_ptr`), the 11 M489 `values-parse`
/// PARSE-1d exports (`air_style_value_abi_version`,
/// `air_style_value_parse_length` / `_color` / `_filter` / `_transform`,
/// `air_style_value_result_ptr` / `_count` / `_stride`,
/// `air_style_value_text_ptr` / `_len`, `air_style_value_error_code`), the 9
/// M537 `values-parse-ext` exports (`air_style_value_parse_shadow_list` /
/// `_font_style` / `_gradient` / `_object_position` /
/// `_background_position` / `_background_size` / `_clip_path` /
/// `_animation_shorthand` / `_transition_shorthand`, sharing the values
/// result/text buffers and folded under `CAP_STYLE_VALUES_PARSE` bit 29), the
/// 11 M501 `inline-parse` PARSE-1c exports (`air_style_inline_abi_version`,
/// `air_style_inline_parse_css_text`, `air_style_inline_set_property`,
/// `air_style_inline_validate_longhand`, `air_style_inline_is_dynamic`,
/// `air_style_inline_entry_count` / `_stride_u32` / `_ptr`,
/// `air_style_inline_text_pool_ptr` / `_len`,
/// `air_style_inline_error_code`), the 3 M537 `inline-parse-ext` serialization
/// exports (`air_style_inline_serialize_entries`,
/// `air_style_inline_serialize_result_ptr`,
/// `air_style_inline_serialize_result_len`, folded under
/// `CAP_STYLE_INLINE_PARSE` bit 30) and the 2 M514/M519 `clip-geometry-box`
/// per-node clip reference-box map exports
/// (`air_style_clip_refbox_map_ptr`, `air_style_clip_refbox_map_len`). M545:
/// the test probe `air_style_clip_parse_box_kind` is gated on the style
/// kernel's probe-only feature `clip-parse-box-probe` (not enabled by the core
/// `abi-v5` profile), so it is no longer part of the linked core surface.
/// M591 adds the 8 `computed-extras` SCX1/SCR1 exports (folded under
/// `CAP_STYLE`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "air_style_abi_version",
    "air_style_clip_refbox_map_len",
    "air_style_clip_refbox_map_ptr",
    "air_style_content_count",
    "air_style_content_len",
    "air_style_content_ptr",
    "air_style_custom_props_count",
    "air_style_custom_props_len",
    "air_style_custom_props_ptr",
    "air_style_custom_props_stride_u32",
    "air_style_errors_ptr",
    "air_style_extras_count",
    "air_style_extras_len",
    "air_style_extras_ptr",
    "air_style_extras_stride_u32",
    "air_style_inline_abi_version",
    "air_style_inline_entry_count",
    "air_style_inline_entry_ptr",
    "air_style_inline_entry_stride_u32",
    "air_style_inline_error_code",
    "air_style_inline_is_dynamic",
    "air_style_inline_parse_css_text",
    "air_style_inline_serialize_entries",
    "air_style_inline_serialize_result_len",
    "air_style_inline_serialize_result_ptr",
    "air_style_inline_set_property",
    "air_style_inline_text_pool_len",
    "air_style_inline_text_pool_ptr",
    "air_style_inline_validate_longhand",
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
    "air_style_value_abi_version",
    "air_style_value_error_code",
    "air_style_value_parse_animation_shorthand",
    "air_style_value_parse_background_position",
    "air_style_value_parse_background_size",
    "air_style_value_parse_clip_path",
    "air_style_value_parse_color",
    "air_style_value_parse_filter",
    "air_style_value_parse_font_style",
    "air_style_value_parse_gradient",
    "air_style_value_parse_length",
    "air_style_value_parse_object_position",
    "air_style_value_parse_shadow_list",
    "air_style_value_parse_transform",
    "air_style_value_parse_transition_shorthand",
    "air_style_value_result_count",
    "air_style_value_result_ptr",
    "air_style_value_result_stride",
    "air_style_value_text_len",
    "air_style_value_text_ptr",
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
/// Core ABI v5 feature capability bit for the 11 additive `air_style_value_*`
/// exports plus the 9 M537 `air_style_value_parse_*` ext exports (bit 29,
/// `CAP_STYLE_VALUES_PARSE` 0x20000000; the ext slice folds under the same
/// bit, mirroring how content-info folds under `CAP_STYLE`).
#[cfg(feature = "abi-v5")]
pub const VALUES_PARSE_CAPABILITY_BIT: u32 = crate::CAP_STYLE_VALUES_PARSE;
/// Core ABI v5 feature capability bit for the 11 additive `air_style_inline_*`
/// exports plus the 3 M537 `air_style_inline_serialize_*` ext exports (bit 30,
/// `CAP_STYLE_INLINE_PARSE` 0x40000000; the ext slice folds under the same
/// bit, mirroring how content-info folds under `CAP_STYLE`).
#[cfg(feature = "abi-v5")]
pub const INLINE_PARSE_CAPABILITY_BIT: u32 = crate::CAP_STYLE_INLINE_PARSE;
/// The 2 additive `clip-geometry-box` map exports (M514/M519:
/// `air_style_clip_refbox_map_ptr` / `air_style_clip_refbox_map_len`) fold
/// under the existing `CAP_STYLE` namespace bit (bit 2, `0x04`): no dedicated
/// capability bit is allocated (all bits 1..30 are used, bit 31 reserved).
/// M545: the test probe `air_style_clip_parse_box_kind` moved behind its own
/// `clip-parse-box-probe` feature and is not compiled into the core.
#[cfg(feature = "abi-v5")]
pub const CLIP_GEOMETRY_BOX_CAPABILITY_BIT: u32 = crate::CAP_STYLE;
/// The 8 additive `computed-extras` SCX1 / SCR1 side-table exports (M591:
/// `air_style_extras_count` / `_ptr` / `_len` / `_stride_u32` and
/// `air_style_custom_props_count` / `_ptr` / `_len` / `_stride_u32`) fold under
/// the existing `CAP_STYLE` namespace bit (bit 2, `0x04`) just like the clip
/// refbox map and content-info exports — no new capability bit is allocated.
#[cfg(feature = "abi-v5")]
pub const COMPUTED_EXTRAS_CAPABILITY_BIT: u32 = crate::CAP_STYLE;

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
