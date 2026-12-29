//! Embedding contract for linking this kernel into a shared core `cdylib`.
//!
//! `crates/audit-core` (or any other embedding cdylib) links this crate as an
//! `rlib` dependency and calls [`init`] at least once. Referencing the crate
//! pulls in the 43 `#[no_mangle] pub extern "C"` `air_render_*` functions
//! defined in [`crate::wasm_abi`]; the linker emits the combined module's
//! single `memory`, `__data_end` and `__heap_base`, so the embedded artifact
//! keeps the same 46 exports / 0 imports contract as the standalone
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
/// Render-plan ABI version returned by `air_render_abi_version` (v3).
pub const ABI_VERSION: u32 = crate::AIR_RENDER_ABI_VERSION;
/// Number of `#[no_mangle]` `air_render_*` function exports.
pub const EXPORT_FUNCTION_COUNT: usize = 43;
/// Total exports of the standalone/embedded render-plan module: 43 functions
/// plus `memory`, `__data_end` and `__heap_base`.
pub const WASM_EXPORT_COUNT: usize = 46;
/// Imports required by the module (none).
pub const WASM_IMPORT_COUNT: usize = 0;
/// Non-function exports supplied by the wasm linker for every cdylib.
pub const NON_FUNCTION_EXPORT_NAMES: [&str; 3] = ["memory", "__data_end", "__heap_base"];

/// Sorted names of the 43 `air_render_*` function exports.
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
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

/// One resolved ABI export: its symbol name and the address of the matching
/// `extern "C"` function in the linked module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExportSymbol {
    pub name: &'static str,
    pub address: usize,
}

/// Addresses of all 43 `air_render_*` exports in [`EXPORT_FUNCTION_NAMES`]
/// order. An embedding crate can use this table to keep every export live or
/// to build its own symbol manifest.
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    [
        ExportSymbol {
            name: "air_render_abi_version",
            address: wasm_abi::air_render_abi_version as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_batch_count",
            address: wasm_abi::air_render_batch_count as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_batch_stride_u32",
            address: wasm_abi::air_render_batch_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_batches_ptr",
            address: wasm_abi::air_render_batches_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_build",
            address: wasm_abi::air_render_build as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_glyph_stride_u32",
            address: wasm_abi::air_render_glyph_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_len",
            address: wasm_abi::air_render_grad_table_len as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_present",
            address: wasm_abi::air_render_grad_table_present as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_ptr",
            address: wasm_abi::air_render_grad_table_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_stop_count",
            address: wasm_abi::air_render_grad_table_stop_count as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_used_texels",
            address: wasm_abi::air_render_grad_table_used_texels as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_version",
            address: wasm_abi::air_render_grad_table_version as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_grad_table_width",
            address: wasm_abi::air_render_grad_table_width as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_gradient_stop_stride_u32",
            address: wasm_abi::air_render_gradient_stop_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_gradient_stride_u32",
            address: wasm_abi::air_render_gradient_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_input_capacity_u32",
            address: wasm_abi::air_render_input_capacity_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_input_ensure_capacity",
            address: wasm_abi::air_render_input_ensure_capacity as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_instance_count",
            address: wasm_abi::air_render_instance_count as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_instance_stride_floats",
            address: wasm_abi::air_render_instance_stride_floats as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_instances_ptr",
            address: wasm_abi::air_render_instances_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_item_count",
            address: wasm_abi::air_render_item_count as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_item_matrices_ptr",
            address: wasm_abi::air_render_item_matrices_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_item_matrix_stride_floats",
            address: wasm_abi::air_render_item_matrix_stride_floats as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_item_stride_floats",
            address: wasm_abi::air_render_item_stride_floats as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_items_ptr",
            address: wasm_abi::air_render_items_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_last_status",
            address: wasm_abi::air_render_last_status as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_node_stride_u32",
            address: wasm_abi::air_render_node_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_plan_version",
            address: wasm_abi::air_render_plan_version as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_protocol_error_len",
            address: wasm_abi::air_render_protocol_error_len as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_protocol_error_ptr",
            address: wasm_abi::air_render_protocol_error_ptr as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_run_stride_u32",
            address: wasm_abi::air_render_run_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_session_free",
            address: wasm_abi::air_render_session_free as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_session_new",
            address: wasm_abi::air_render_session_new as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_gradients",
            address: wasm_abi::air_render_set_gradients as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_styles",
            address: wasm_abi::air_render_set_styles as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_text",
            address: wasm_abi::air_render_set_text as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_transforms",
            address: wasm_abi::air_render_set_transforms as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_tree",
            address: wasm_abi::air_render_set_tree as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_set_viewport",
            address: wasm_abi::air_render_set_viewport as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_style_stride_u32",
            address: wasm_abi::air_render_style_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_transform_stride_u32",
            address: wasm_abi::air_render_transform_stride_u32 as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_unsupported_feature",
            address: wasm_abi::air_render_unsupported_feature as *const () as usize,
        },
        ExportSymbol {
            name: "air_render_unsupported_node",
            address: wasm_abi::air_render_unsupported_node as *const () as usize,
        },
    ]
}

/// Idempotent initializer for an embedding cdylib.
///
/// Call at least once from the embedding crate: an unreferenced Cargo
/// dependency is not linked and exports nothing. Touches this thread's
/// session thread-local without allocating or clearing existing sessions
/// (the shared `audit-arena` singleton backing input staging is initialized
/// lazily on the first staging call), and observes the export table so all 43
/// `air_render_*` symbols stay live through LTO and wasm section GC. Returns
/// `STATUS_OK` (0) and defines no wasm export itself.
pub fn init() -> u32 {
    wasm_abi::ensure_thread_local_state();
    let symbols = export_symbols();
    core::hint::black_box(symbols.as_ptr());
    crate::STATUS_OK
}
