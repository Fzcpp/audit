//! Layout namespace (`air_layout_*`, 34 exports by default; 40 under Cargo
//! feature `abi-v2`; 44 under Cargo feature `abi-v3` and `abi-v4`; 54 under
//! Cargo feature `abi-v5`, which also enables the layout kernel's
//! `text-layout-v1`, `sticky-v1` and `math-expr-v1` features: 44 + 5
//! `air_layout_text_*` + 4 `air_layout_sticky_*` displacement exports + 1
//! `air_layout_set_math_expressions`) linked from
//! `audit-layout-kernel` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-layout-kernel/src/v2_abi.rs`
//! (standalone ABI v2, 0 imports, 34 default function exports + 6 additive
//! `abi-v2` CAP_TEXT exports + 4 `abi-v3` handoff segment exports + 5
//! `text-layout-v1` exports + 4 `sticky-v1` exports + 1 `math-expr-v1` export
//! + `memory`
//! / `__data_end` / `__heap_base`). The kernel's `core_embed` module is
//! re-exported here; [`init`] and [`force_link`] retain every active C ABI
//! export through LTO and wasm section GC.

pub use audit_layout_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_LAYOUT;

/// The 34 `air_layout_*` exports that the unified core preserves verbatim
/// under the default core ABI v1 profile.
#[cfg(not(feature = "abi-v2"))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_layout_abi_version",
    "air_layout_apply_delta",
    "air_layout_clip_count",
    "air_layout_clip_ptr",
    "air_layout_input_capacity",
    "air_layout_input_ensure_capacity",
    "air_layout_input_ptr",
    "air_layout_lines_count",
    "air_layout_lines_ptr",
    "air_layout_lines_stride",
    "air_layout_output_count",
    "air_layout_output_ptr",
    "air_layout_output_stride",
    "air_layout_pseudo_count",
    "air_layout_pseudo_ptr",
    "air_layout_register_font_asset",
    "air_layout_relayout",
    "air_layout_relayout_viewport",
    "air_layout_session_free",
    "air_layout_session_new",
    "air_layout_set_clip_shapes",
    "air_layout_set_pseudo_specs",
    "air_layout_set_side_tables",
    "air_layout_set_tree",
    "air_layout_set_tree_flat_styles",
    "air_layout_stage_text_run",
    "air_layout_sticky_count",
    "air_layout_sticky_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// The 40 `air_layout_*` exports under core ABI v2: the 34 v1 exports plus
/// the 6 additive CAP_TEXT text-output exports from layout ABI v2 `abi-v2`.
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_layout_abi_version",
    "air_layout_apply_delta",
    "air_layout_clip_count",
    "air_layout_clip_ptr",
    "air_layout_glyphs_count",
    "air_layout_glyphs_ptr",
    "air_layout_glyphs_stride",
    "air_layout_input_capacity",
    "air_layout_input_ensure_capacity",
    "air_layout_input_ptr",
    "air_layout_lines_count",
    "air_layout_lines_ptr",
    "air_layout_lines_stride",
    "air_layout_output_count",
    "air_layout_output_ptr",
    "air_layout_output_stride",
    "air_layout_pseudo_count",
    "air_layout_pseudo_ptr",
    "air_layout_register_font_asset",
    "air_layout_relayout",
    "air_layout_relayout_viewport",
    "air_layout_session_free",
    "air_layout_session_new",
    "air_layout_set_clip_shapes",
    "air_layout_set_pseudo_specs",
    "air_layout_set_side_tables",
    "air_layout_set_text_options",
    "air_layout_set_tree",
    "air_layout_set_tree_flat_styles",
    "air_layout_stage_text_run",
    "air_layout_sticky_count",
    "air_layout_sticky_ptr",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// The 44 `air_layout_*` exports under core ABI v3 and v4: the 40 v2 exports
/// plus the 4 handoff segment exports (M242 consumers
/// `air_layout_set_tree_from_segments` /
/// `air_layout_set_side_tables_ust1_from_segment` and M247 producers
/// `air_layout_publish_segments` / `air_layout_segment_id`).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v5")))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_layout_abi_version",
    "air_layout_apply_delta",
    "air_layout_clip_count",
    "air_layout_clip_ptr",
    "air_layout_glyphs_count",
    "air_layout_glyphs_ptr",
    "air_layout_glyphs_stride",
    "air_layout_input_capacity",
    "air_layout_input_ensure_capacity",
    "air_layout_input_ptr",
    "air_layout_lines_count",
    "air_layout_lines_ptr",
    "air_layout_lines_stride",
    "air_layout_output_count",
    "air_layout_output_ptr",
    "air_layout_output_stride",
    "air_layout_pseudo_count",
    "air_layout_pseudo_ptr",
    "air_layout_publish_segments",
    "air_layout_register_font_asset",
    "air_layout_relayout",
    "air_layout_relayout_viewport",
    "air_layout_segment_id",
    "air_layout_session_free",
    "air_layout_session_new",
    "air_layout_set_clip_shapes",
    "air_layout_set_pseudo_specs",
    "air_layout_set_side_tables",
    "air_layout_set_side_tables_ust1_from_segment",
    "air_layout_set_text_options",
    "air_layout_set_tree",
    "air_layout_set_tree_flat_styles",
    "air_layout_set_tree_from_segments",
    "air_layout_stage_text_run",
    "air_layout_sticky_count",
    "air_layout_sticky_ptr",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// The 54 `air_layout_*` exports under core ABI v5: the 44 v3 exports plus
/// the 5 M389 `text-layout-v1` text-layout exports
/// (`air_layout_text_abi_version`, `air_layout_text_cluster_boundaries`,
/// `air_layout_text_break_opportunities`, `air_layout_text_kinsoku_intervals`,
/// `air_layout_text_measure`) and the 4 M423 `sticky-v1` sticky displacement
/// exports (`air_layout_sticky_set_scroll`, `air_layout_sticky_disp_count`,
/// `air_layout_sticky_disp_ptr`, `air_layout_sticky_disp_stride_u32`) plus the
/// 1 M591 `math-expr-v1` export (`air_layout_set_math_expressions`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "air_layout_abi_version",
    "air_layout_apply_delta",
    "air_layout_clip_count",
    "air_layout_clip_ptr",
    "air_layout_glyphs_count",
    "air_layout_glyphs_ptr",
    "air_layout_glyphs_stride",
    "air_layout_input_capacity",
    "air_layout_input_ensure_capacity",
    "air_layout_input_ptr",
    "air_layout_lines_count",
    "air_layout_lines_ptr",
    "air_layout_lines_stride",
    "air_layout_output_count",
    "air_layout_output_ptr",
    "air_layout_output_stride",
    "air_layout_pseudo_count",
    "air_layout_pseudo_ptr",
    "air_layout_publish_segments",
    "air_layout_register_font_asset",
    "air_layout_relayout",
    "air_layout_relayout_viewport",
    "air_layout_segment_id",
    "air_layout_session_free",
    "air_layout_session_new",
    "air_layout_set_clip_shapes",
    "air_layout_set_math_expressions",
    "air_layout_set_pseudo_specs",
    "air_layout_set_side_tables",
    "air_layout_set_side_tables_ust1_from_segment",
    "air_layout_set_text_options",
    "air_layout_set_tree",
    "air_layout_set_tree_flat_styles",
    "air_layout_set_tree_from_segments",
    "air_layout_stage_text_run",
    "air_layout_sticky_count",
    "air_layout_sticky_disp_count",
    "air_layout_sticky_disp_ptr",
    "air_layout_sticky_disp_stride_u32",
    "air_layout_sticky_ptr",
    "air_layout_sticky_set_scroll",
    "air_layout_text_abi_version",
    "air_layout_text_break_opportunities",
    "air_layout_text_cluster_boundaries",
    "air_layout_text_kinsoku_intervals",
    "air_layout_text_measure",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// Core ABI v5 feature capability bit for the 5 additive `air_layout_text_*`
/// exports (bit 18, `CAP_LAYOUT_TEXT` 0x40000).
#[cfg(feature = "abi-v5")]
pub const TEXT_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT_TEXT;

/// Core ABI v5 feature capability bit for the 4 additive `air_layout_sticky_*`
/// sticky-v1 displacement exports (bit 24, `CAP_LAYOUT_STICKY_V1` 0x1000000).
#[cfg(feature = "abi-v5")]
pub const STICKY_V1_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT_STICKY_V1;

/// The additive `math-expr-v1` export (`air_layout_set_math_expressions`,
/// M591) folds under the existing `CAP_LAYOUT` namespace bit (bit 1, `0x02`)
/// — no new capability bit is allocated.
#[cfg(feature = "abi-v5")]
pub const MATH_EXPR_V1_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT;

/// Retain every active `air_layout_*` C ABI export in the unified core
/// artifact.
///
/// Delegates to [`core_embed::force_link`]; returns the number of non-null
/// retained symbols (`34` by default, `40` under feature `abi-v2`, `44` under
/// feature `abi-v3`, `54` under feature `abi-v5`).
pub fn force_link() -> usize {
    core_embed::force_link()
}

/// Initialize the embedded layout kernel and return its ABI version (`2`).
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() -> u32 {
    core_embed::init()
}
