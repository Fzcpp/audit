//! Layout namespace (`air_layout_*`, 54 exports): the 44 base/handoff exports
//! plus the layout kernel's `text-layout-v1` (5 `air_layout_text_*`),
//! `sticky-v1` (4 `air_layout_sticky_*` displacement exports) and
//! `math-expr-v1` (1 `air_layout_set_math_expressions`) exports, linked from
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

/// The 54 `air_layout_*` exports of the unified core: the 44 base/handoff
/// exports (34 default + 6 `abi-v2` CAP_TEXT + 4 `abi-v3` handoff segment
/// exports) plus the 5 M389 `text-layout-v1` text-layout exports
/// (`air_layout_text_abi_version`, `air_layout_text_cluster_boundaries`,
/// `air_layout_text_break_opportunities`, `air_layout_text_kinsoku_intervals`,
/// `air_layout_text_measure`), the 4 M423 `sticky-v1` sticky displacement
/// exports (`air_layout_sticky_set_scroll`, `air_layout_sticky_disp_count`,
/// `air_layout_sticky_disp_ptr`, `air_layout_sticky_disp_stride_u32`) and the
/// 1 M591 `math-expr-v1` export (`air_layout_set_math_expressions`).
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

/// Capability bit for the 5 additive `air_layout_text_*` exports (bit 18,
/// `CAP_LAYOUT_TEXT` 0x40000).
pub const TEXT_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT_TEXT;

/// Capability bit for the 4 additive `air_layout_sticky_*` sticky-v1
/// displacement exports (bit 24, `CAP_LAYOUT_STICKY_V1` 0x1000000).
pub const STICKY_V1_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT_STICKY_V1;

/// The additive `math-expr-v1` export (`air_layout_set_math_expressions`,
/// M591) folds under the existing `CAP_LAYOUT` namespace bit (bit 1, `0x02`)
/// — no new capability bit is allocated.
pub const MATH_EXPR_V1_CAPABILITY_BIT: u32 = crate::CAP_LAYOUT;

/// Retain every active `air_layout_*` C ABI export in the unified core
/// artifact.
///
/// Delegates to [`core_embed::force_link`]; returns the number of non-null
/// retained symbols (`54`).
pub fn force_link() -> usize {
    core_embed::force_link()
}

/// Initialize the embedded layout kernel and return its ABI version (`2`).
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() -> u32 {
    core_embed::init()
}
