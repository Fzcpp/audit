//! Embedding surface for linking `audit-layout-kernel` into a unified core crate
//! (for example `crates/audit-core`) as an `rlib` dependency.
//!
//! The standalone `cdylib` build stays unchanged with the default feature set:
//! the 34 `air_layout_*` C ABI functions plus the linker-provided `memory`,
//! `__data_end` and `__heap_base` exports (37 total, 0 imports). With
//! `--features abi-v2` six additive CAP_TEXT exports are enabled (40 functions,
//! 43 exports total): `air_layout_set_text_options`, `air_layout_glyphs_*` and
//! `air_layout_text_out_*`. With `--features abi-v3` (implies `abi-v2`) four
//! Stage 5 handoff exports are added (44 functions, 47 exports total): M242
//! consumers `air_layout_set_tree_from_segments` /
//! `air_layout_set_side_tables_ust1_from_segment` and M247 producers
//! `air_layout_publish_segments` / `air_layout_segment_id`. With the
//! default-off `text-layout-v1` feature (implies `abi-v2`, M389) five additive
//! `air_layout_text_*` exports are added (45 functions under abi-v2, 49 under
//! abi-v3; M396 wires them into this embedding surface for core ABI v5). With
//! the independent default-off `sticky-v1` feature (M423, does not imply
//! `abi-v2`) four additive sticky displacement exports are added
//! (`air_layout_sticky_set_scroll`, `air_layout_sticky_disp_count`,
//! `air_layout_sticky_disp_ptr`, `air_layout_sticky_disp_stride_u32`): 38
//! functions under the default surface, 44 under abi-v2, 48 under abi-v3, 49
//! under abi-v2+text-layout-v1, 53 under abi-v3+text-layout-v1.
//!
//! When linked into a host `cdylib`:
//!
//! - Call [`init`] (or [`force_link`]) from a reachable host entry point so LTO
//!   and `--gc-sections` retain all active C ABI exports.
//! - This crate defines no linear memory, no `#[no_mangle]` statics, no global
//!   allocator and no panic handler. The host `cdylib` emits the single
//!   `memory` / `__data_end` / `__heap_base` trio and shared runtime symbols,
//!   so linking alongside other kernels cannot collide on duplicate globals.
//! - The safe Rust API lives in [`v2_abi`] and is re-exported here for hosts
//!   that prefer a single import root ([`V2AbiSession`], [`V2AbiHeader`], ...).

pub use crate::v2_abi;

pub use crate::v2_abi::{
    V2AbiCacheStats, V2AbiCapabilities, V2AbiDelta, V2AbiDeltaDesc, V2AbiDeltaReport, V2AbiError,
    V2AbiHeader, V2AbiMeasureMemoStats, V2AbiNewRowDesc, V2AbiNodePatchDesc,
    V2AbiOutputAvailability, V2AbiPseudoSpecDesc, V2AbiRelayoutReport, V2AbiRowSelectorDesc,
    V2AbiSession, V2AbiSetTreeReport, V2AbiTextDecodeReason, V2AbiTextEncoding, V2AbiTextMetrics,
    V2AbiTextRunDesc, V2AbiTextRunInput, V2_ABI_VERSION,
};

/// Prefix shared by every C ABI export owned by this crate.
pub const EXPORT_PREFIX: &str = "air_layout_";

/// Number of `air_layout_*` C ABI functions exported by the standalone `cdylib`.
///
/// 34 with the default feature set; 38 with the additive `sticky-v1` slice
/// (M423: 4 sticky displacement exports, independent of `abi-v2`); 40 under
/// `abi-v2` (CAP_TEXT: `set_text_options`, glyph rows, text_out); 44 under
/// `abi-v3` (the 40 v2 functions + 4 handoff exports: M242 consumers
/// `set_tree_from_segments` / `set_side_tables_ust1_from_segment` + M247
/// producers `publish_segments` / `segment_id`); 45 / 49 with the additive
/// `text-layout-v1` feature (5 `air_layout_text_*` exports) combined with
/// `abi-v2` / `abi-v3`. Each of those surfaces gains +4 when `sticky-v1` is
/// also enabled (38 / 44 / 48 / 49 / 53).
/// Number of `air_layout_*` C ABI functions exported with default (v1).
#[cfg(all(not(feature = "abi-v2"), not(feature = "sticky-v1")))]
pub const EXPORT_COUNT: usize = 34;
/// Number of `air_layout_*` C ABI functions exported with default (v1) + sticky-v1.
#[cfg(all(not(feature = "abi-v2"), feature = "sticky-v1"))]
pub const EXPORT_COUNT: usize = 38;
/// Number of `air_layout_*` C ABI functions exported with abi-v2.
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
pub const EXPORT_COUNT: usize = 40;
/// Number of `air_layout_*` C ABI functions exported with abi-v2 + text-layout-v1.
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", not(feature = "sticky-v1")))]
pub const EXPORT_COUNT: usize = 45;
/// Number of `air_layout_*` C ABI functions exported with abi-v2 + sticky-v1.
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), feature = "sticky-v1"))]
pub const EXPORT_COUNT: usize = 44;
/// Number of `air_layout_*` C ABI functions exported with abi-v2 + text-layout-v1 + sticky-v1.
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", feature = "sticky-v1"))]
pub const EXPORT_COUNT: usize = 49;
/// Number of `air_layout_*` C ABI functions exported with abi-v3.
#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
pub const EXPORT_COUNT: usize = 44;
/// Number of `air_layout_*` C ABI functions exported with abi-v3 + text-layout-v1.
#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", not(feature = "sticky-v1")))]
pub const EXPORT_COUNT: usize = 49;
/// Number of `air_layout_*` C ABI functions exported with abi-v3 + sticky-v1.
#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), feature = "sticky-v1"))]
pub const EXPORT_COUNT: usize = 48;
/// Number of `air_layout_*` C ABI functions exported with abi-v3 + text-layout-v1 + sticky-v1.
#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", feature = "sticky-v1"))]
pub const EXPORT_COUNT: usize = 53;

/// Total exports of the standalone `cdylib`: [`EXPORT_COUNT`] functions +
/// `memory`, `__data_end` and `__heap_base` (linker-synthesized, not owned by
/// this crate).
pub const STANDALONE_WASM_EXPORT_COUNT: usize = EXPORT_COUNT + 3;

/// Sorted names of the 34 `air_layout_*` C ABI exports (default (v1)).
#[cfg(all(not(feature = "abi-v2"), not(feature = "sticky-v1")))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 38 `air_layout_*` C ABI exports (default (v1) + sticky-v1).
#[cfg(all(not(feature = "abi-v2"), feature = "sticky-v1"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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
    "air_layout_sticky_disp_count",
    "air_layout_sticky_disp_ptr",
    "air_layout_sticky_disp_stride_u32",
    "air_layout_sticky_ptr",
    "air_layout_sticky_set_scroll",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// Sorted names of the 40 `air_layout_*` C ABI exports (abi-v2).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 45 `air_layout_*` C ABI exports (abi-v2 + text-layout-v1).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", not(feature = "sticky-v1")))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 44 `air_layout_*` C ABI exports (abi-v2 + sticky-v1).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), feature = "sticky-v1"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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
    "air_layout_sticky_disp_count",
    "air_layout_sticky_disp_ptr",
    "air_layout_sticky_disp_stride_u32",
    "air_layout_sticky_ptr",
    "air_layout_sticky_set_scroll",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// Sorted names of the 49 `air_layout_*` C ABI exports (abi-v2 + text-layout-v1 + sticky-v1).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", feature = "sticky-v1"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 44 `air_layout_*` C ABI exports (abi-v3).
#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 49 `air_layout_*` C ABI exports (abi-v3 + text-layout-v1).
#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", not(feature = "sticky-v1")))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

/// Sorted names of the 48 `air_layout_*` C ABI exports (abi-v3 + sticky-v1).
#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), feature = "sticky-v1"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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
    "air_layout_sticky_disp_count",
    "air_layout_sticky_disp_ptr",
    "air_layout_sticky_disp_stride_u32",
    "air_layout_sticky_ptr",
    "air_layout_sticky_set_scroll",
    "air_layout_text_out_len",
    "air_layout_text_out_ptr",
    "air_layout_touched_count",
    "air_layout_touched_ptr",
    "air_layout_touched_range_count",
    "air_layout_touched_range_stride",
    "air_layout_touched_ranges_ptr",
    "air_layout_touched_stride",
];

/// Sorted names of the 53 `air_layout_*` C ABI exports (abi-v3 + text-layout-v1 + sticky-v1).
#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", feature = "sticky-v1"))]
pub const EXPORTS: [&str; EXPORT_COUNT] = [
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

#[cfg(all(not(feature = "abi-v2"), not(feature = "sticky-v1")))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(not(feature = "abi-v2"), feature = "sticky-v1"))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_ptr as *const (),
        crate::v2_abi::air_layout_sticky_disp_stride_u32 as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_sticky_set_scroll as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", not(feature = "sticky-v1")))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::text_layout::air_layout_text_abi_version as *const (),
        crate::text_layout::air_layout_text_break_opportunities as *const (),
        crate::text_layout::air_layout_text_cluster_boundaries as *const (),
        crate::text_layout::air_layout_text_kinsoku_intervals as *const (),
        crate::text_layout::air_layout_text_measure as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), feature = "sticky-v1"))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_ptr as *const (),
        crate::v2_abi::air_layout_sticky_disp_stride_u32 as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_sticky_set_scroll as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", feature = "sticky-v1"))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_ptr as *const (),
        crate::v2_abi::air_layout_sticky_disp_stride_u32 as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_sticky_set_scroll as *const (),
        crate::text_layout::air_layout_text_abi_version as *const (),
        crate::text_layout::air_layout_text_break_opportunities as *const (),
        crate::text_layout::air_layout_text_cluster_boundaries as *const (),
        crate::text_layout::air_layout_text_kinsoku_intervals as *const (),
        crate::text_layout::air_layout_text_measure as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), not(feature = "sticky-v1")))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_publish_segments as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_segment_id as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_side_tables_ust1_from_segment as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_set_tree_from_segments as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", not(feature = "sticky-v1")))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_publish_segments as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_segment_id as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_side_tables_ust1_from_segment as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_set_tree_from_segments as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::text_layout::air_layout_text_abi_version as *const (),
        crate::text_layout::air_layout_text_break_opportunities as *const (),
        crate::text_layout::air_layout_text_cluster_boundaries as *const (),
        crate::text_layout::air_layout_text_kinsoku_intervals as *const (),
        crate::text_layout::air_layout_text_measure as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), feature = "sticky-v1"))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_publish_segments as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_segment_id as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_side_tables_ust1_from_segment as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_set_tree_from_segments as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_ptr as *const (),
        crate::v2_abi::air_layout_sticky_disp_stride_u32 as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_sticky_set_scroll as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", feature = "sticky-v1"))]
fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
    [
        crate::v2_abi::air_layout_abi_version as *const (),
        crate::v2_abi::air_layout_apply_delta as *const (),
        crate::v2_abi::air_layout_clip_count as *const (),
        crate::v2_abi::air_layout_clip_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_count as *const (),
        crate::v2_abi::air_layout_glyphs_ptr as *const (),
        crate::v2_abi::air_layout_glyphs_stride as *const (),
        crate::v2_abi::air_layout_input_capacity as *const (),
        crate::v2_abi::air_layout_input_ensure_capacity as *const (),
        crate::v2_abi::air_layout_input_ptr as *const (),
        crate::v2_abi::air_layout_lines_count as *const (),
        crate::v2_abi::air_layout_lines_ptr as *const (),
        crate::v2_abi::air_layout_lines_stride as *const (),
        crate::v2_abi::air_layout_output_count as *const (),
        crate::v2_abi::air_layout_output_ptr as *const (),
        crate::v2_abi::air_layout_output_stride as *const (),
        crate::v2_abi::air_layout_pseudo_count as *const (),
        crate::v2_abi::air_layout_pseudo_ptr as *const (),
        crate::v2_abi::air_layout_publish_segments as *const (),
        crate::v2_abi::air_layout_register_font_asset as *const (),
        crate::v2_abi::air_layout_relayout as *const (),
        crate::v2_abi::air_layout_relayout_viewport as *const (),
        crate::v2_abi::air_layout_segment_id as *const (),
        crate::v2_abi::air_layout_session_free as *const (),
        crate::v2_abi::air_layout_session_new as *const (),
        crate::v2_abi::air_layout_set_clip_shapes as *const (),
        crate::v2_abi::air_layout_set_pseudo_specs as *const (),
        crate::v2_abi::air_layout_set_side_tables as *const (),
        crate::v2_abi::air_layout_set_side_tables_ust1_from_segment as *const (),
        crate::v2_abi::air_layout_set_text_options as *const (),
        crate::v2_abi::air_layout_set_tree as *const (),
        crate::v2_abi::air_layout_set_tree_flat_styles as *const (),
        crate::v2_abi::air_layout_set_tree_from_segments as *const (),
        crate::v2_abi::air_layout_stage_text_run as *const (),
        crate::v2_abi::air_layout_sticky_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_count as *const (),
        crate::v2_abi::air_layout_sticky_disp_ptr as *const (),
        crate::v2_abi::air_layout_sticky_disp_stride_u32 as *const (),
        crate::v2_abi::air_layout_sticky_ptr as *const (),
        crate::v2_abi::air_layout_sticky_set_scroll as *const (),
        crate::text_layout::air_layout_text_abi_version as *const (),
        crate::text_layout::air_layout_text_break_opportunities as *const (),
        crate::text_layout::air_layout_text_cluster_boundaries as *const (),
        crate::text_layout::air_layout_text_kinsoku_intervals as *const (),
        crate::text_layout::air_layout_text_measure as *const (),
        crate::v2_abi::air_layout_text_out_len as *const (),
        crate::v2_abi::air_layout_text_out_ptr as *const (),
        crate::v2_abi::air_layout_touched_count as *const (),
        crate::v2_abi::air_layout_touched_ptr as *const (),
        crate::v2_abi::air_layout_touched_range_count as *const (),
        crate::v2_abi::air_layout_touched_range_stride as *const (),
        crate::v2_abi::air_layout_touched_ranges_ptr as *const (),
        crate::v2_abi::air_layout_touched_stride as *const (),
    ]
}

/// Sorted export names owned by this crate (alias for [`EXPORTS`]).
pub fn export_names() -> &'static [&'static str] {
    &EXPORTS
}

/// Layout kernel ABI version (`2`), equal to `air_layout_abi_version()`.
pub fn abi_version() -> u32 {
    crate::v2_abi::air_layout_abi_version()
}

/// Addresses of every `air_layout_*` C ABI export, in [`EXPORTS`] order.
#[inline(never)]
pub fn export_symbols() -> [usize; EXPORT_COUNT] {
    export_symbol_table().map(|ptr| ptr as usize)
}

/// Retain every `air_layout_*` C ABI export in a linking `cdylib`.
///
/// References all exports through an opaque value so LTO / `--gc-sections`
/// cannot drop them when the crate is linked as an `rlib`. Idempotent; returns
/// the number of non-null symbols (always [`EXPORT_COUNT`]: 34 default, 38
/// with `sticky-v1`, 40 under `abi-v2`, 44 under `abi-v3`, 45 / 49 with
/// `text-layout-v1`, +4 with `sticky-v1`).
#[inline(never)]
pub fn force_link() -> usize {
    let symbols = export_symbol_table();
    let mut retained = 0usize;
    for ptr in std::hint::black_box(&symbols).iter() {
        if !(*ptr).is_null() {
            retained += 1;
        }
    }
    retained
}

/// Initialize embedded use from a unified core host.
///
/// Retains every C ABI export via [`force_link`], touches the shared arena
/// input staging state so the first host call observes initialized state, and
/// returns the layout ABI version ([`V2_ABI_VERSION`]). Idempotent.
pub fn init() -> u32 {
    let _ = force_link();
    let _ = crate::v2_abi::air_layout_input_capacity();
    crate::v2_abi::air_layout_abi_version()
}
