//! Style namespace (`air_style_*`, 15 exports) linked from
//! `audit-style-kernel` as an `rlib` dependency.
//!
//! Export contract source: `crates/audit-style-kernel/src/abi.rs` (standalone
//! ABI v1, 0 imports, 15 function exports + `memory` / `__data_end` /
//! `__heap_base`). The kernel's `core_embed` module is re-exported here;
//! [`init`] and [`force_link`] retain all 15 C ABI exports through LTO and
//! wasm section GC.

pub use audit_style_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_STYLE;

/// The 15 `air_style_*` exports that the unified core preserves verbatim.
pub const EXPORT_NAMES: &[&str] = &[
    "air_style_abi_version",
    "air_style_errors_ptr",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_node_count",
    "air_style_recomputed_count",
    "air_style_register_rules",
    "air_style_resolve",
    "air_style_session_free",
    "air_style_session_new",
    "air_style_set_tree",
    "air_style_side_bytes_len",
    "air_style_side_bytes_ptr",
    "air_style_side_row_count",
    "air_style_styles_ptr",
];

/// Retain every `air_style_*` C ABI export in the unified core artifact.
///
/// Delegates to [`core_embed::force_link`]; idempotent.
pub fn force_link() {
    core_embed::force_link()
}

/// Initialize the embedded style kernel thread-local state.
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() {
    core_embed::init()
}
