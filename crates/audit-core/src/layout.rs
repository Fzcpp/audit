//! Layout namespace skeleton (`air_layout_*`, 34 exports).
//!
//! Export contract source: `crates/audit-layout-kernel/src/v2_abi.rs`
//! (standalone ABI v2, 0 imports, 34 function exports + `memory` /
//! `__data_end` / `__heap_base`). The layout kernel is embedded into this
//! crate as an rlib in a later integration step; until then this module
//! only pins the namespace export-name list and its capability bit.

/// Capability bit set in `air_core_capabilities()` once this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_LAYOUT;

/// The 34 `air_layout_*` exports that the unified core must preserve verbatim.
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
