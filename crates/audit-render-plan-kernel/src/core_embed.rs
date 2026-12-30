//! Embedding contract for linking this kernel into a shared core `cdylib`.
//!
//! `crates/audit-core` (or any other embedding cdylib) links this crate as an
//! `rlib` dependency and calls [`init`] at least once. Referencing the crate
//! pulls in the 43 `#[no_mangle] pub extern "C"` `air_render_*` functions
//! defined in [`crate::wasm_abi`]; with Cargo feature `abi-v2` (default off)
//! the 9 additive exports (M199 §3: UST1 side tables, clip table, draw map;
//! plus the 2 M231 text-shadow output exports) are compiled in as well
//! (52 functions). Cargo feature `abi-v3 = ["abi-v2"]` (default off, M243)
//! adds the 3 handoff segment consumer exports (55 functions / 58 exports);
//! Cargo feature `abi-v4 = ["abi-v3"]` (default off, M297) adds the 13 S2e
//! exports (blend input staging, group table, filter-state descriptor
//! tables; 68 functions / 71 exports), and Cargo feature
//! `abi-v5 = ["abi-v4"]` (default off, M335) adds the 5 S2d resource /
//! image-item exports (73 functions / 76 exports); Cargo feature
//! `abi-v6 = ["abi-v5"]` (default off, M378) adds the 4 S2f exports
//! (`air_render_set_context` + the 3 `air_render_bg_layer_info_*` exports;
//! 77 functions / 80 exports); the
//! `air_render_abi_version()` namespace version stays 3. The linker emits the
//! combined module's single `memory`, `__data_end` and `__heap_base`, so the
//! embedded artifact keeps the same 46 exports (55 with `abi-v2`, 58 with
//! `abi-v3`, 71 with `abi-v4`, 76 with `abi-v5`, 80 with `abi-v6`) / 0 imports contract as the standalone
//! `dist/audit_render_plan_kernel.wasm`.
//!
//! This module defines no `#[no_mangle]` / `#[export_name]` symbols and no
//! `static mut`; session state lives in the `const`-initialized thread-local
//! `RefCell` session table in `wasm_abi` and input staging lives in the shared
//! `audit-arena` thread-local singleton Render slot, so linking several
//! kernels into one core cannot collide on render-plan symbols or globals and
//! the kernels share one arena per thread. Export names use only the
//! `air_render_` prefix, disjoint from `air_layout_*`, `air_style_*`, `fs_*`
//! and `air_core_*`.

use crate::wasm_abi;

/// Prefix shared by every function export of this kernel.
pub const NAMESPACE_PREFIX: &str = "air_render_";
/// Render-plan ABI version returned by `air_render_abi_version` (v3; the
/// Phase 4 additions are additive exports gated by CAP_RENDER_EXT 0x800 and
/// keep the namespace ABI at 3).
pub const ABI_VERSION: u32 = crate::AIR_RENDER_ABI_VERSION;
/// Number of `#[no_mangle]` `air_render_*` function exports: 43 in the v1
/// artifact, 52 with Cargo feature `abi-v2` (43 v1 + 7 Phase 4 + 2 text-shadow
/// output exports), 55 with Cargo feature `abi-v3` (52 + 3 handoff segment
/// consumer exports), 68 with Cargo feature `abi-v4` (55 + 13 S2e exports:
/// `air_render_set_blend`, 3 group table exports, 9 filter-state table
/// exports), 73 with Cargo feature `abi-v5` (68 + 5 S2d resource / image-item
/// exports: `air_render_set_resources`, `air_render_resource_stride_u32`,
/// `air_render_image_item_count` / `_ptr` / `_stride_floats`).
#[cfg(not(feature = "abi-v2"))]
pub const EXPORT_FUNCTION_COUNT: usize = 43;
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const EXPORT_FUNCTION_COUNT: usize = 52;
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub const EXPORT_FUNCTION_COUNT: usize = 55;
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub const EXPORT_FUNCTION_COUNT: usize = 68;
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
pub const EXPORT_FUNCTION_COUNT: usize = 73;
#[cfg(feature = "abi-v6")]
pub const EXPORT_FUNCTION_COUNT: usize = 77;
/// Total exports of the standalone/embedded render-plan module: 43 functions
/// plus `memory`, `__data_end` and `__heap_base` (55 with `abi-v2`, 58 with
/// `abi-v3`, 71 with `abi-v4`, 76 with `abi-v5`).
#[cfg(not(feature = "abi-v2"))]
pub const WASM_EXPORT_COUNT: usize = 46;
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const WASM_EXPORT_COUNT: usize = 55;
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub const WASM_EXPORT_COUNT: usize = 58;
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub const WASM_EXPORT_COUNT: usize = 71;
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
pub const WASM_EXPORT_COUNT: usize = 76;
#[cfg(feature = "abi-v6")]
pub const WASM_EXPORT_COUNT: usize = 80;
/// Imports required by the module (none).
pub const WASM_IMPORT_COUNT: usize = 0;
/// Non-function exports supplied by the wasm linker for every cdylib.
pub const NON_FUNCTION_EXPORT_NAMES: [&str; 3] = ["memory", "__data_end", "__heap_base"];

/// Sorted names of the 43 v1 `air_render_*` function exports (the feature-off
/// contract, and the committed standalone `dist/` artifact contract).
pub const V1_EXPORT_FUNCTION_NAMES: [&str; 43] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_build",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_gradients",
    "air_render_set_styles",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];

/// Sorted names of the `air_render_*` function exports of the active build:
/// the 43 v1 names when `abi-v2` is off, the 52-name v2 surface (v1 + 7
/// Phase 4 exports + 2 text-shadow output exports) with `abi-v2` only, or
/// the 55-name v3 surface (v2 + 3 handoff segment consumers) with `abi-v3`.
#[cfg(not(feature = "abi-v2"))]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = V1_EXPORT_FUNCTION_NAMES;
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_build",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_gradients",
    "air_render_set_side_tables",
    "air_render_set_styles",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];
/// Sorted 55-name `abi-v3` surface: the 52 `abi-v2` names plus the 3 handoff
/// segment consumer exports (`air_render_set_side_tables_from_segment`,
/// `air_render_set_styles_from_segment`, `air_render_set_tree_from_segments`).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_build",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_gradients",
    "air_render_set_side_tables",
    "air_render_set_side_tables_from_segment",
    "air_render_set_styles",
    "air_render_set_styles_from_segment",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_tree_from_segments",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];

/// Sorted 68-name `abi-v4` surface (M297): the 55 `abi-v3` names plus the 13
/// S2e exports (`air_render_set_blend`, the group table trio
/// `air_render_group_count` / `_ptr` / `_stride_floats`, and the 9
/// filter-state descriptor table exports `air_render_filter_state_*`,
/// `air_render_filter_step_*`, `air_render_filter_function_*`).
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_build",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_filter_function_count",
    "air_render_filter_function_ptr",
    "air_render_filter_function_stride_floats",
    "air_render_filter_state_count",
    "air_render_filter_state_ptr",
    "air_render_filter_state_stride_floats",
    "air_render_filter_step_count",
    "air_render_filter_step_ptr",
    "air_render_filter_step_stride_floats",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_group_count",
    "air_render_group_ptr",
    "air_render_group_stride_floats",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_blend",
    "air_render_set_gradients",
    "air_render_set_side_tables",
    "air_render_set_side_tables_from_segment",
    "air_render_set_styles",
    "air_render_set_styles_from_segment",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_tree_from_segments",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];


/// Sorted 73-name `abi-v5` surface (M335): the 68 `abi-v4` names plus the 5
/// S2d exports (`air_render_set_resources`, `air_render_resource_stride_u32`,
/// `air_render_image_item_count` / `_ptr` / `_stride_floats`).
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_build",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_filter_function_count",
    "air_render_filter_function_ptr",
    "air_render_filter_function_stride_floats",
    "air_render_filter_state_count",
    "air_render_filter_state_ptr",
    "air_render_filter_state_stride_floats",
    "air_render_filter_step_count",
    "air_render_filter_step_ptr",
    "air_render_filter_step_stride_floats",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_group_count",
    "air_render_group_ptr",
    "air_render_group_stride_floats",
    "air_render_image_item_count",
    "air_render_image_item_ptr",
    "air_render_image_item_stride_floats",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_resource_stride_u32",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_blend",
    "air_render_set_gradients",
    "air_render_set_resources",
    "air_render_set_side_tables",
    "air_render_set_side_tables_from_segment",
    "air_render_set_styles",
    "air_render_set_styles_from_segment",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_tree_from_segments",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];

/// Sorted 77-name `abi-v6` surface (M378): the 73 `abi-v5` names plus the 4
/// S2f exports (`air_render_set_context`, `air_render_bg_layer_info_count` /
/// `_ptr` / `_stride_floats`).
#[cfg(feature = "abi-v6")]
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_bg_layer_info_count",
    "air_render_bg_layer_info_ptr",
    "air_render_bg_layer_info_stride_floats",
    "air_render_build",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_filter_function_count",
    "air_render_filter_function_ptr",
    "air_render_filter_function_stride_floats",
    "air_render_filter_state_count",
    "air_render_filter_state_ptr",
    "air_render_filter_state_stride_floats",
    "air_render_filter_step_count",
    "air_render_filter_step_ptr",
    "air_render_filter_step_stride_floats",
    "air_render_glyph_stride_u32",
    "air_render_grad_table_len",
    "air_render_grad_table_present",
    "air_render_grad_table_ptr",
    "air_render_grad_table_stop_count",
    "air_render_grad_table_used_texels",
    "air_render_grad_table_version",
    "air_render_grad_table_width",
    "air_render_gradient_stop_stride_u32",
    "air_render_gradient_stride_u32",
    "air_render_group_count",
    "air_render_group_ptr",
    "air_render_group_stride_floats",
    "air_render_image_item_count",
    "air_render_image_item_ptr",
    "air_render_image_item_stride_floats",
    "air_render_input_capacity_u32",
    "air_render_input_ensure_capacity",
    "air_render_instance_count",
    "air_render_instance_stride_floats",
    "air_render_instances_ptr",
    "air_render_item_count",
    "air_render_item_matrices_ptr",
    "air_render_item_matrix_stride_floats",
    "air_render_item_stride_floats",
    "air_render_items_ptr",
    "air_render_last_status",
    "air_render_node_stride_u32",
    "air_render_plan_version",
    "air_render_protocol_error_len",
    "air_render_protocol_error_ptr",
    "air_render_resource_stride_u32",
    "air_render_run_stride_u32",
    "air_render_session_free",
    "air_render_session_new",
    "air_render_set_blend",
    "air_render_set_context",
    "air_render_set_gradients",
    "air_render_set_resources",
    "air_render_set_side_tables",
    "air_render_set_side_tables_from_segment",
    "air_render_set_styles",
    "air_render_set_styles_from_segment",
    "air_render_set_text",
    "air_render_set_transforms",
    "air_render_set_tree",
    "air_render_set_tree_from_segments",
    "air_render_set_viewport",
    "air_render_style_stride_u32",
    "air_render_text_shadow_count",
    "air_render_text_shadow_ptr",
    "air_render_transform_stride_u32",
    "air_render_unsupported_feature",
    "air_render_unsupported_node",
];

/// One resolved ABI export: its symbol name and the address of the matching
/// `extern "C"` function in the linked module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExportSymbol {
    pub name: &'static str,
    pub address: usize,
}

macro_rules! render_symbol {
    ($name:ident) => {
        ExportSymbol {
            name: stringify!($name),
            address: wasm_abi::$name as *const () as usize,
        }
    };
}

/// Addresses of all active `air_render_*` exports in [`EXPORT_FUNCTION_NAMES`]
/// order. An embedding crate can use this table to keep every export live or
/// to build its own symbol manifest.
#[cfg(not(feature = "abi-v2"))]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_build),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}

/// Addresses of all 52 active `air_render_*` exports in
/// [`EXPORT_FUNCTION_NAMES`] order (feature `abi-v2` only).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_build),
        render_symbol!(air_render_clip_table_height),
        render_symbol!(air_render_clip_table_len),
        render_symbol!(air_render_clip_table_ptr),
        render_symbol!(air_render_clip_table_width),
        render_symbol!(air_render_draw_item_count),
        render_symbol!(air_render_draw_items_ptr),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_side_tables),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_text_shadow_count),
        render_symbol!(air_render_text_shadow_ptr),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}

/// Addresses of all 55 active `air_render_*` exports in
/// [`EXPORT_FUNCTION_NAMES`] order (feature `abi-v3`: the 52 `abi-v2` exports
/// plus the 3 handoff segment consumers).
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_build),
        render_symbol!(air_render_clip_table_height),
        render_symbol!(air_render_clip_table_len),
        render_symbol!(air_render_clip_table_ptr),
        render_symbol!(air_render_clip_table_width),
        render_symbol!(air_render_draw_item_count),
        render_symbol!(air_render_draw_items_ptr),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_side_tables),
        render_symbol!(air_render_set_side_tables_from_segment),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_styles_from_segment),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_tree_from_segments),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_text_shadow_count),
        render_symbol!(air_render_text_shadow_ptr),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}

/// Addresses of all 68 active `air_render_*` exports in
/// [`EXPORT_FUNCTION_NAMES`] order (feature `abi-v4`: the 55 `abi-v3` exports
/// plus the 13 S2e blend / group / filter-state exports).
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_build),
        render_symbol!(air_render_clip_table_height),
        render_symbol!(air_render_clip_table_len),
        render_symbol!(air_render_clip_table_ptr),
        render_symbol!(air_render_clip_table_width),
        render_symbol!(air_render_draw_item_count),
        render_symbol!(air_render_draw_items_ptr),
        render_symbol!(air_render_filter_function_count),
        render_symbol!(air_render_filter_function_ptr),
        render_symbol!(air_render_filter_function_stride_floats),
        render_symbol!(air_render_filter_state_count),
        render_symbol!(air_render_filter_state_ptr),
        render_symbol!(air_render_filter_state_stride_floats),
        render_symbol!(air_render_filter_step_count),
        render_symbol!(air_render_filter_step_ptr),
        render_symbol!(air_render_filter_step_stride_floats),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_group_count),
        render_symbol!(air_render_group_ptr),
        render_symbol!(air_render_group_stride_floats),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_blend),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_side_tables),
        render_symbol!(air_render_set_side_tables_from_segment),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_styles_from_segment),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_tree_from_segments),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_text_shadow_count),
        render_symbol!(air_render_text_shadow_ptr),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}


/// Addresses of all active `air_render_*` exports in [`EXPORT_FUNCTION_NAMES`]
/// order (feature `abi-v5`: the 68 `abi-v4` exports plus the 5 S2d resource /
/// image-item exports).
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_build),
        render_symbol!(air_render_clip_table_height),
        render_symbol!(air_render_clip_table_len),
        render_symbol!(air_render_clip_table_ptr),
        render_symbol!(air_render_clip_table_width),
        render_symbol!(air_render_draw_item_count),
        render_symbol!(air_render_draw_items_ptr),
        render_symbol!(air_render_filter_function_count),
        render_symbol!(air_render_filter_function_ptr),
        render_symbol!(air_render_filter_function_stride_floats),
        render_symbol!(air_render_filter_state_count),
        render_symbol!(air_render_filter_state_ptr),
        render_symbol!(air_render_filter_state_stride_floats),
        render_symbol!(air_render_filter_step_count),
        render_symbol!(air_render_filter_step_ptr),
        render_symbol!(air_render_filter_step_stride_floats),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_group_count),
        render_symbol!(air_render_group_ptr),
        render_symbol!(air_render_group_stride_floats),
        render_symbol!(air_render_image_item_count),
        render_symbol!(air_render_image_item_ptr),
        render_symbol!(air_render_image_item_stride_floats),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_resource_stride_u32),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_blend),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_resources),
        render_symbol!(air_render_set_side_tables),
        render_symbol!(air_render_set_side_tables_from_segment),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_styles_from_segment),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_tree_from_segments),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_text_shadow_count),
        render_symbol!(air_render_text_shadow_ptr),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}

/// Addresses of all active `air_render_*` exports in [`EXPORT_FUNCTION_NAMES`]
/// order (feature `abi-v6`: the 73 `abi-v5` exports plus the 4 S2f exports).
#[cfg(feature = "abi-v6")]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        render_symbol!(air_render_abi_version),
        render_symbol!(air_render_batch_count),
        render_symbol!(air_render_batch_stride_u32),
        render_symbol!(air_render_batches_ptr),
        render_symbol!(air_render_bg_layer_info_count),
        render_symbol!(air_render_bg_layer_info_ptr),
        render_symbol!(air_render_bg_layer_info_stride_floats),
        render_symbol!(air_render_build),
        render_symbol!(air_render_clip_table_height),
        render_symbol!(air_render_clip_table_len),
        render_symbol!(air_render_clip_table_ptr),
        render_symbol!(air_render_clip_table_width),
        render_symbol!(air_render_draw_item_count),
        render_symbol!(air_render_draw_items_ptr),
        render_symbol!(air_render_filter_function_count),
        render_symbol!(air_render_filter_function_ptr),
        render_symbol!(air_render_filter_function_stride_floats),
        render_symbol!(air_render_filter_state_count),
        render_symbol!(air_render_filter_state_ptr),
        render_symbol!(air_render_filter_state_stride_floats),
        render_symbol!(air_render_filter_step_count),
        render_symbol!(air_render_filter_step_ptr),
        render_symbol!(air_render_filter_step_stride_floats),
        render_symbol!(air_render_glyph_stride_u32),
        render_symbol!(air_render_grad_table_len),
        render_symbol!(air_render_grad_table_present),
        render_symbol!(air_render_grad_table_ptr),
        render_symbol!(air_render_grad_table_stop_count),
        render_symbol!(air_render_grad_table_used_texels),
        render_symbol!(air_render_grad_table_version),
        render_symbol!(air_render_grad_table_width),
        render_symbol!(air_render_gradient_stop_stride_u32),
        render_symbol!(air_render_gradient_stride_u32),
        render_symbol!(air_render_group_count),
        render_symbol!(air_render_group_ptr),
        render_symbol!(air_render_group_stride_floats),
        render_symbol!(air_render_image_item_count),
        render_symbol!(air_render_image_item_ptr),
        render_symbol!(air_render_image_item_stride_floats),
        render_symbol!(air_render_input_capacity_u32),
        render_symbol!(air_render_input_ensure_capacity),
        render_symbol!(air_render_instance_count),
        render_symbol!(air_render_instance_stride_floats),
        render_symbol!(air_render_instances_ptr),
        render_symbol!(air_render_item_count),
        render_symbol!(air_render_item_matrices_ptr),
        render_symbol!(air_render_item_matrix_stride_floats),
        render_symbol!(air_render_item_stride_floats),
        render_symbol!(air_render_items_ptr),
        render_symbol!(air_render_last_status),
        render_symbol!(air_render_node_stride_u32),
        render_symbol!(air_render_plan_version),
        render_symbol!(air_render_protocol_error_len),
        render_symbol!(air_render_protocol_error_ptr),
        render_symbol!(air_render_resource_stride_u32),
        render_symbol!(air_render_run_stride_u32),
        render_symbol!(air_render_session_free),
        render_symbol!(air_render_session_new),
        render_symbol!(air_render_set_blend),
        render_symbol!(air_render_set_context),
        render_symbol!(air_render_set_gradients),
        render_symbol!(air_render_set_resources),
        render_symbol!(air_render_set_side_tables),
        render_symbol!(air_render_set_side_tables_from_segment),
        render_symbol!(air_render_set_styles),
        render_symbol!(air_render_set_styles_from_segment),
        render_symbol!(air_render_set_text),
        render_symbol!(air_render_set_transforms),
        render_symbol!(air_render_set_tree),
        render_symbol!(air_render_set_tree_from_segments),
        render_symbol!(air_render_set_viewport),
        render_symbol!(air_render_style_stride_u32),
        render_symbol!(air_render_text_shadow_count),
        render_symbol!(air_render_text_shadow_ptr),
        render_symbol!(air_render_transform_stride_u32),
        render_symbol!(air_render_unsupported_feature),
        render_symbol!(air_render_unsupported_node),
    ]
}

/// Idempotent initializer for an embedding cdylib.
///
/// Call at least once from the embedding crate: an unreferenced Cargo
/// dependency is not linked and exports nothing. Touches this thread's
/// session thread-local without allocating or clearing existing sessions
/// (the shared `audit-arena` singleton backing input staging is initialized
/// lazily on the first staging call), and observes the export table so every
/// active `air_render_*` symbol stays live through LTO and wasm section GC.
/// Returns `STATUS_OK` (0) and defines no wasm export itself.
pub fn init() -> u32 {
    wasm_abi::ensure_thread_local_state();
    let symbols = export_symbols();
    core::hint::black_box(symbols.as_ptr());
    crate::STATUS_OK
}
