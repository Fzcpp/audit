//! Render-plan namespace skeleton (`air_render_*`, 43 exports).
//!
//! Export contract source: `crates/audit-render-plan-kernel/src/wasm_abi.rs`
//! (standalone ABI v3, 0 imports, 43 function exports + `memory` /
//! `__data_end` / `__heap_base`; input/output row layouts are documented in
//! `crates/audit-render-plan-kernel/ABI.md`). The render-plan kernel is
//! embedded into this crate as an rlib in a later integration step; until
//! then this module only pins the namespace export-name list and its
//! capability bit.

/// Capability bit set in `air_core_capabilities()` once this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_RENDER_PLAN;

/// The 43 `air_render_*` exports that the unified core must preserve verbatim.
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
