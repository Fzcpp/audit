//! Layout namespace (`air_layout_*`, 34 exports) linked from
//! `audit-layout-kernel` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-layout-kernel/src/v2_abi.rs`
//! (standalone ABI v2, 0 imports, 34 function exports + `memory` /
//! `__data_end` / `__heap_base`). The kernel's `core_embed` module is
//! re-exported here; [`init`] and [`force_link`] retain all 34 C ABI exports
//! through LTO and wasm section GC.

pub use audit_layout_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_LAYOUT;

/// The 34 `air_layout_*` exports that the unified core preserves verbatim.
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

/// Retain every `air_layout_*` C ABI export in the unified core artifact.
///
/// Delegates to [`core_embed::force_link`]; returns the number of non-null
/// retained symbols (`34`).
pub fn force_link() -> usize {
    core_embed::force_link()
}

/// Initialize the embedded layout kernel and return its ABI version (`2`).
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() -> u32 {
    core_embed::init()
}
