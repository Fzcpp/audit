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
//! under abi-v2+text-layout-v1, 53 under abi-v3+text-layout-v1. With the
//! independent default-off `hooks-v1` feature (M462 HOOKS-1 phase A) two
//! additive typed layout-extras exports are added
//! (`air_layout_set_layout_extras`, `air_layout_layout_extras_stride_u32`):
//! every surface above gains +2 (36 / 40 / 42 / 46 / 47 / 51 / 46 / 51 / 50 /
//! 55 without `sticky-v1`, and +2 on each sticky combination).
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

/// Maps an export ident to its defining module path (`text_layout` owns the 5
/// M389 `air_layout_text_*` exports; every other export lives in `v2_abi`).
macro_rules! export_sym {
    (air_layout_text_abi_version) => { crate::text_layout::air_layout_text_abi_version };
    (air_layout_text_break_opportunities) => { crate::text_layout::air_layout_text_break_opportunities };
    (air_layout_text_cluster_boundaries) => { crate::text_layout::air_layout_text_cluster_boundaries };
    (air_layout_text_kinsoku_intervals) => { crate::text_layout::air_layout_text_kinsoku_intervals };
    (air_layout_text_measure) => { crate::text_layout::air_layout_text_measure };
    (air_layout_set_math_expressions) => { crate::v2_abi::air_layout_set_math_expressions };
    ($name:ident) => { crate::v2_abi::$name };
}

/// Sorted insertion point of the `math-expr-v1` export
/// (`air_layout_set_math_expressions` sits between `set_clip_shapes` and
/// `set_pseudo_specs` in every combination list).
const MATH_EXPR_V1_EXPORT_NAME: &str = "air_layout_set_math_expressions";

const fn str_le(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut i = 0usize;
    while i < a.len() && i < b.len() {
        if a[i] != b[i] {
            return a[i] < b[i];
        }
        i += 1;
    }
    a.len() <= b.len()
}

const fn insert_math_expr_insert_index<const N: usize>(base: &[&str; N]) -> usize {
    if cfg!(feature = "math-expr-v1") {
        let mut i = 0usize;
        while i < N {
            if !str_le(base[i], MATH_EXPR_V1_EXPORT_NAME) {
                return i;
            }
            i += 1;
        }
        N
    } else {
        usize::MAX
    }
}

const fn build_exports_with_math<const N: usize, const OUT: usize>(
    base: [&'static str; N],
    insert_at: usize,
) -> [&'static str; OUT] {
    let mut out = [""; OUT];
    let mut i = 0usize;
    let mut o = 0usize;
    while o < OUT {
        if insert_at != usize::MAX && o == insert_at {
            out[o] = MATH_EXPR_V1_EXPORT_NAME;
        } else if i < N {
            out[o] = base[i];
            i += 1;
        } else {
            out[o] = MATH_EXPR_V1_EXPORT_NAME;
        }
        o += 1;
    }
    out
}

/// Generates `EXPORT_COUNT`, the sorted `EXPORTS` name array and
/// `export_symbol_table` from one ident list (one arm per feature combination).
/// The default (no `math-expr-v1`) expansion stays token-identical to the
/// pre-M591 macro so the standalone default artifact stays byte-stable.
#[cfg(not(feature = "math-expr-v1"))]
macro_rules! define_exports {
    ($count:expr, [$($name:ident),* $(,)?]) => {
        /// Number of `air_layout_*` C ABI functions exported by the standalone
        /// `cdylib` for the active feature combination.
        pub const EXPORT_COUNT: usize = $count;
        /// Sorted names of the `air_layout_*` C ABI exports for the active feature
        /// combination.
        pub const EXPORTS: [&str; EXPORT_COUNT] = [$(stringify!($name)),*];
        fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
            [$(export_sym!($name) as *const ()),*]
        }
    };
}

/// `math-expr-v1` expansion: inserts `air_layout_set_math_expressions` into
/// every feature combination at its sorted position.
#[cfg(feature = "math-expr-v1")]
macro_rules! define_exports {
    ($count:expr, [$($name:ident),* $(,)?]) => {
        /// Number of `air_layout_*` C ABI functions exported by the standalone
        /// `cdylib` for the active feature combination (plus `math-expr-v1`).
        pub const EXPORT_COUNT: usize = $count + 1;
        const BASE_EXPORT_NAMES: [&str; $count] = [$(stringify!($name)),*];
        const MATH_EXPR_INSERT_AT: usize = insert_math_expr_insert_index(&BASE_EXPORT_NAMES);
        /// Sorted names of the `air_layout_*` C ABI exports for the active feature
        /// combination.
        pub const EXPORTS: [&str; EXPORT_COUNT] =
            build_exports_with_math::<$count, EXPORT_COUNT>(BASE_EXPORT_NAMES, MATH_EXPR_INSERT_AT);
        fn export_symbol_table() -> [*const (); EXPORT_COUNT] {
            let base: [usize; $count] = [$(export_sym!($name) as *const () as usize),*];
            let math_expr_sym: usize =
                export_sym!(air_layout_set_math_expressions) as *const () as usize;
            let mut out = [0usize; EXPORT_COUNT];
            let mut bi = 0usize;
            let mut oi = 0usize;
            while oi < EXPORT_COUNT {
                if oi == MATH_EXPR_INSERT_AT {
                    out[oi] = math_expr_sym;
                    oi += 1;
                    continue;
                }
                if bi < $count {
                    out[oi] = base[bi];
                    bi += 1;
                }
                oi += 1;
            }
            out.map(|addr| addr as *const ())
        }
    };
}

/// Total exports of the standalone `cdylib`: [`EXPORT_COUNT`] functions +
/// `memory`, `__data_end` and `__heap_base` (linker-synthesized, not owned by
/// this crate).
pub const STANDALONE_WASM_EXPORT_COUNT: usize = EXPORT_COUNT + 3;

#[cfg(all(not(feature = "abi-v2"), not(feature = "sticky-v1"), not(feature = "hooks-v1")))]
// default
define_exports!(34, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(not(feature = "abi-v2"), not(feature = "sticky-v1"), feature = "hooks-v1"))]
// default + hooks-v1
define_exports!(36, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(not(feature = "abi-v2"), feature = "sticky-v1", not(feature = "hooks-v1")))]
// default + sticky-v1
define_exports!(38, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(not(feature = "abi-v2"), feature = "sticky-v1", feature = "hooks-v1"))]
// default + sticky-v1 + hooks-v1
define_exports!(40, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1"), not(feature = "hooks-v1")))]
// abi-v2
define_exports!(40, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), not(feature = "sticky-v1"), feature = "hooks-v1"))]
// abi-v2 + hooks-v1
define_exports!(42, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), feature = "sticky-v1", not(feature = "hooks-v1")))]
// abi-v2 + sticky-v1
define_exports!(44, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), not(feature = "text-layout-v1"), feature = "sticky-v1", feature = "hooks-v1"))]
// abi-v2 + sticky-v1 + hooks-v1
define_exports!(46, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", not(feature = "sticky-v1"), not(feature = "hooks-v1")))]
// abi-v2 + text-layout-v1
define_exports!(45, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", not(feature = "sticky-v1"), feature = "hooks-v1"))]
// abi-v2 + text-layout-v1 + hooks-v1
define_exports!(47, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", feature = "sticky-v1", not(feature = "hooks-v1")))]
// abi-v2 + text-layout-v1 + sticky-v1
define_exports!(49, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", not(feature = "abi-v3"), feature = "text-layout-v1", feature = "sticky-v1", feature = "hooks-v1"))]
// abi-v2 + text-layout-v1 + sticky-v1 + hooks-v1
define_exports!(51, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), not(feature = "sticky-v1"), not(feature = "hooks-v1")))]
// abi-v3
define_exports!(44, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), not(feature = "sticky-v1"), feature = "hooks-v1"))]
// abi-v3 + hooks-v1
define_exports!(46, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), feature = "sticky-v1", not(feature = "hooks-v1")))]
// abi-v3 + sticky-v1
define_exports!(48, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", not(feature = "text-layout-v1"), feature = "sticky-v1", feature = "hooks-v1"))]
// abi-v3 + sticky-v1 + hooks-v1
define_exports!(50, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", not(feature = "sticky-v1"), not(feature = "hooks-v1")))]
// abi-v3 + text-layout-v1
define_exports!(49, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", not(feature = "sticky-v1"), feature = "hooks-v1"))]
// abi-v3 + text-layout-v1 + hooks-v1
define_exports!(51, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_ptr,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", feature = "sticky-v1", not(feature = "hooks-v1")))]
// abi-v3 + text-layout-v1 + sticky-v1
define_exports!(53, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

#[cfg(all(feature = "abi-v2", feature = "abi-v3", feature = "text-layout-v1", feature = "sticky-v1", feature = "hooks-v1"))]
// abi-v3 + text-layout-v1 + sticky-v1 + hooks-v1
define_exports!(55, [
    air_layout_abi_version,
    air_layout_apply_delta,
    air_layout_clip_count,
    air_layout_clip_ptr,
    air_layout_glyphs_count,
    air_layout_glyphs_ptr,
    air_layout_glyphs_stride,
    air_layout_input_capacity,
    air_layout_input_ensure_capacity,
    air_layout_input_ptr,
    air_layout_layout_extras_stride_u32,
    air_layout_lines_count,
    air_layout_lines_ptr,
    air_layout_lines_stride,
    air_layout_output_count,
    air_layout_output_ptr,
    air_layout_output_stride,
    air_layout_pseudo_count,
    air_layout_pseudo_ptr,
    air_layout_publish_segments,
    air_layout_register_font_asset,
    air_layout_relayout,
    air_layout_relayout_viewport,
    air_layout_segment_id,
    air_layout_session_free,
    air_layout_session_new,
    air_layout_set_clip_shapes,
    air_layout_set_layout_extras,
    air_layout_set_pseudo_specs,
    air_layout_set_side_tables,
    air_layout_set_side_tables_ust1_from_segment,
    air_layout_set_text_options,
    air_layout_set_tree,
    air_layout_set_tree_flat_styles,
    air_layout_set_tree_from_segments,
    air_layout_stage_text_run,
    air_layout_sticky_count,
    air_layout_sticky_disp_count,
    air_layout_sticky_disp_ptr,
    air_layout_sticky_disp_stride_u32,
    air_layout_sticky_ptr,
    air_layout_sticky_set_scroll,
    air_layout_text_abi_version,
    air_layout_text_break_opportunities,
    air_layout_text_cluster_boundaries,
    air_layout_text_kinsoku_intervals,
    air_layout_text_measure,
    air_layout_text_out_len,
    air_layout_text_out_ptr,
    air_layout_touched_count,
    air_layout_touched_ptr,
    air_layout_touched_range_count,
    air_layout_touched_range_stride,
    air_layout_touched_ranges_ptr,
    air_layout_touched_stride,
]);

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
/// the number of non-null symbols (always [`EXPORT_COUNT`]).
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
