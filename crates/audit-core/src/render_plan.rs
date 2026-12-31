//! Render-plan namespace (`air_render_*`, 43 exports by default; 52 under
//! Cargo feature `abi-v2`; 55 under Cargo feature `abi-v3`; 73 under Cargo
//! feature `abi-v4`, which aggregates the render kernel's `abi-v4` (13 S2e
//! filters/groups exports, M297) and `abi-v5` (5 S2d resources/image-item
//! exports, M335); 101 under Cargo feature `abi-v5`, which enables the render
//! kernel's `abi-v13` (implies `abi-v12` -> `abi-v11` -> `abi-v10` ->
//! `abi-v9` -> `abi-v8` -> ... -> `abi-v2`): `abi-v6` (4 S2f
//! context/bg-layer exports, M378), `abi-v7` (3 S2i Stage B instance-range
//! exports, M381), `abi-v8` (2 GEOM-1 clip-path exports, M390), `abi-v9` (3
//! COMP-1 phase 2 composed filter-matrix exports, M415), `abi-v10` (3 GEOM-2
//! G2-b background-layer geometry exports, M424), `abi-v11` (3 COMP-1a
//! per-step filter-matrix exports, M478), `abi-v12` (3 COMP-1b conic
//! procedural-params exports, M488) and `abi-v13` (7 COMP-1d group paint
//! bounds / outsets exports, M506)) linked from `audit-render-plan-kernel` as
//! an `rlib` dependency.
//!
//! Export contract source: `crates/audit-render-plan-kernel/src/wasm_abi.rs`
//! (standalone ABI v3, 0 imports, 43 default function exports + 9 additive
//! `abi-v2` CAP_RENDER_EXT exports + 3 `abi-v3` handoff segment consumers +
//! 13 `abi-v4` S2e exports + 5 `abi-v5` S2d exports + 4 `abi-v6` S2f exports
//! + 3 `abi-v7` S2i Stage B exports + 2 `abi-v8` GEOM-1 exports + 3 `abi-v9`
//! COMP-1 filter-matrix exports + 3 `abi-v10` GEOM-2 bg-geometry exports +
//! 3 `abi-v11` COMP-1a filter-step-matrix exports + 3 `abi-v12` COMP-1b
//! bg-conic exports + 7 `abi-v13` COMP-1d group-bounds exports + `memory` /
//! `__data_end` / `__heap_base`; input/output row layouts are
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
#[cfg(all(feature = "abi-v3", not(feature = "abi-v4")))]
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

/// The 73 `air_render_*` exports under core ABI v4 (M367): the 55 v3 exports
/// plus the 13 render-kernel `abi-v4` S2e filters/groups exports (M297:
/// `air_render_set_blend`, the group table trio
/// `air_render_group_count` / `_ptr` / `_stride_floats`, and the 9
/// filter-state descriptor table exports `air_render_filter_state_*`,
/// `air_render_filter_step_*`, `air_render_filter_function_*`) and the 5
/// render-kernel `abi-v5` S2d resources/image-item exports (M335:
/// `air_render_resource_stride_u32`, `air_render_set_resources`,
/// `air_render_image_item_count` / `_ptr` / `_stride_floats`).
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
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

/// The 101 `air_render_*` exports under core ABI v5 (M396; M439 aggregates
/// render `abi-v10`; M518 aggregates render `abi-v13`): the 73 v4 exports
/// plus the 4 render-kernel `abi-v6` S2f exports (M378:
/// `air_render_set_context` and the 3 `air_render_bg_layer_info_*` exports),
/// the 3 render-kernel `abi-v7` S2i Stage B exports (M381:
/// `air_render_item_instance_range_count` / `_ptr` / `_stride_u32`), the 2
/// render-kernel `abi-v8` GEOM-1 exports (M390:
/// `air_render_clip_refbox_stride_u32`, `air_render_set_clip_refbox`), the 3
/// render-kernel `abi-v9` COMP-1 phase 2 exports (M415:
/// `air_render_filter_matrix_count` / `_ptr` / `_stride_floats`), the 3
/// render-kernel `abi-v10` GEOM-2 G2-b exports (M424:
/// `air_render_bg_geometry_count` / `_ptr` / `_stride_floats`), the 3
/// render-kernel `abi-v11` COMP-1a per-step filter-matrix exports (M478:
/// `air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats`), the 3
/// render-kernel `abi-v12` COMP-1b conic exports (M488:
/// `air_render_bg_conic_count` / `_ptr` / `_stride_floats`) and the 7
/// render-kernel `abi-v13` COMP-1d group paint bounds exports (M506:
/// `air_render_group_bounds_abi_version`, `air_render_group_shadow_outset`,
/// `air_render_group_blur_outset`,
/// `air_render_group_bounds_in_stride_floats`,
/// `air_render_group_bounds_out_stride_floats`,
/// `air_render_group_bounds_compute`,
/// `air_render_group_bounds_max_dimension`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "air_render_abi_version",
    "air_render_batch_count",
    "air_render_batch_stride_u32",
    "air_render_batches_ptr",
    "air_render_bg_conic_count",
    "air_render_bg_conic_ptr",
    "air_render_bg_conic_stride_floats",
    "air_render_bg_geometry_count",
    "air_render_bg_geometry_ptr",
    "air_render_bg_geometry_stride_floats",
    "air_render_bg_layer_info_count",
    "air_render_bg_layer_info_ptr",
    "air_render_bg_layer_info_stride_floats",
    "air_render_build",
    "air_render_clip_refbox_stride_u32",
    "air_render_clip_table_height",
    "air_render_clip_table_len",
    "air_render_clip_table_ptr",
    "air_render_clip_table_width",
    "air_render_draw_item_count",
    "air_render_draw_items_ptr",
    "air_render_filter_function_count",
    "air_render_filter_function_ptr",
    "air_render_filter_function_stride_floats",
    "air_render_filter_matrix_count",
    "air_render_filter_matrix_ptr",
    "air_render_filter_matrix_stride_floats",
    "air_render_filter_state_count",
    "air_render_filter_state_ptr",
    "air_render_filter_state_stride_floats",
    "air_render_filter_step_count",
    "air_render_filter_step_matrix_count",
    "air_render_filter_step_matrix_ptr",
    "air_render_filter_step_matrix_stride_floats",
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
    "air_render_group_blur_outset",
    "air_render_group_bounds_abi_version",
    "air_render_group_bounds_compute",
    "air_render_group_bounds_in_stride_floats",
    "air_render_group_bounds_max_dimension",
    "air_render_group_bounds_out_stride_floats",
    "air_render_group_count",
    "air_render_group_ptr",
    "air_render_group_shadow_outset",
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
    "air_render_item_instance_range_count",
    "air_render_item_instance_range_ptr",
    "air_render_item_instance_range_stride_u32",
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
    "air_render_set_clip_refbox",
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

/// Core ABI v5 feature capability bit for the 4 additive S2f render exports
/// (bit 15, `CAP_RENDER_S2F_CONTEXT` 0x8000).
#[cfg(feature = "abi-v5")]
pub const S2F_CONTEXT_CAPABILITY_BIT: u32 = crate::CAP_RENDER_S2F_CONTEXT;
/// Core ABI v5 feature capability bit for the 3 additive S2i Stage B
/// instance-range render exports (bit 16, `CAP_RENDER_S2I_INSTANCE_RANGE`
/// 0x10000).
#[cfg(feature = "abi-v5")]
pub const S2I_INSTANCE_RANGE_CAPABILITY_BIT: u32 = crate::CAP_RENDER_S2I_INSTANCE_RANGE;
/// Core ABI v5 feature capability bit for the 2 additive GEOM-1 clip-path
/// render exports (bit 17, `CAP_RENDER_GEOM_CLIP` 0x20000).
#[cfg(feature = "abi-v5")]
pub const GEOM_CLIP_CAPABILITY_BIT: u32 = crate::CAP_RENDER_GEOM_CLIP;
/// Core ABI v5 feature capability bit for the 3 additive COMP-1 phase 2
/// composed filter-matrix render exports (bit 22, `CAP_RENDER_FILTER_MATRIX`
/// 0x400000).
#[cfg(feature = "abi-v5")]
pub const FILTER_MATRIX_CAPABILITY_BIT: u32 = crate::CAP_RENDER_FILTER_MATRIX;
/// Core ABI v5 feature capability bit for the 3 additive GEOM-2 G2-b
/// background-layer geometry render exports (bit 23,
/// `CAP_RENDER_BG_GEOMETRY` 0x800000).
#[cfg(feature = "abi-v5")]
pub const BG_GEOMETRY_CAPABILITY_BIT: u32 = crate::CAP_RENDER_BG_GEOMETRY;
/// Core ABI v5 feature capability bit for the 3 additive COMP-1a per-step
/// filter-matrix render exports (bit 26, `CAP_RENDER_FILTER_STEP_MATRIX`
/// 0x4000000).
#[cfg(feature = "abi-v5")]
pub const FILTER_STEP_MATRIX_CAPABILITY_BIT: u32 = crate::CAP_RENDER_FILTER_STEP_MATRIX;
/// Core ABI v5 feature capability bit for the 3 additive COMP-1b conic
/// render exports (bit 27, `CAP_RENDER_BG_CONIC` 0x8000000).
#[cfg(feature = "abi-v5")]
pub const BG_CONIC_CAPABILITY_BIT: u32 = crate::CAP_RENDER_BG_CONIC;
/// Core ABI v5 feature capability bit for the 7 additive COMP-1d group paint
/// bounds render exports (bit 28, `CAP_RENDER_GROUP_BOUNDS` 0x10000000).
#[cfg(feature = "abi-v5")]
pub const GROUP_BOUNDS_CAPABILITY_BIT: u32 = crate::CAP_RENDER_GROUP_BOUNDS;

/// Initialize the embedded render-plan kernel and retain its active C ABI
/// exports (`43` by default, `52` under feature `abi-v2`, `55` under feature
/// `abi-v3`, `73` under feature `abi-v4`, `101` under feature `abi-v5`).
///
/// Delegates to [`core_embed::init`]; idempotent and returns `0` (`STATUS_OK`).
pub fn init() -> u32 {
    core_embed::init()
}
