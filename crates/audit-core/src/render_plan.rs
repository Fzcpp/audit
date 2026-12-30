//! Render-plan namespace (`air_render_*`, 43 exports by default; 52 under
//! Cargo feature `abi-v2`; 55 under Cargo feature `abi-v3`) linked from
//! `audit-render-plan-kernel` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-render-plan-kernel/src/wasm_abi.rs`
//! (standalone ABI v3, 0 imports, 43 default function exports + 9 additive
//! `abi-v2` CAP_RENDER_EXT exports + 3 `abi-v3` handoff segment consumers +
//! `memory` / `__data_end` / `__heap_base`; input/output row layouts are
//! documented in `crates/audit-render-plan-kernel/ABI.md`). The kernel's
//! `core_embed` module is re-exported here; [`init`] touches the render-plan
//! thread-local state and retains every active C ABI export through LTO and
//! wasm section GC.

pub use audit_render_plan_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_RENDER_PLAN;

/// The 43 `air_render_*` exports that the unified core preserves verbatim
/// under the default core ABI v1 profile.
#[cfg(not(feature = "abi-v2"))]
pub const EXPORT_NAMES: &[&str] = &[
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

/// The 52 `air_render_*` exports under core ABI v2: the 43 v1 exports plus
/// the 9 additive CAP_RENDER_EXT exports (7 side-table / clip-table /
/// draw-map exports from M206/M210 + the 2 M231 text-shadow output exports).
#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]
pub const EXPORT_NAMES: &[&str] = &[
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

/// The 55 `air_render_*` exports under core ABI v3: the 52 v2 exports plus
/// the 3 M243 handoff segment consumers
/// (`air_render_set_side_tables_from_segment`,
/// `air_render_set_styles_from_segment`, `air_render_set_tree_from_segments`).
#[cfg(feature = "abi-v3")]
pub const EXPORT_NAMES: &[&str] = &[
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

/// Initialize the embedded render-plan kernel and retain its active C ABI
/// exports (`43` by default, `52` under feature `abi-v2`, `55` under feature
/// `abi-v3`).
///
/// Delegates to [`core_embed::init`]; idempotent and returns `0` (`STATUS_OK`).
pub fn init() -> u32 {
    core_embed::init()
}
