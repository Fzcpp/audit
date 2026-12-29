//! Style namespace skeleton (`air_style_*`, 15 exports).
//!
//! Export contract source: `crates/audit-style-kernel/src/abi.rs` (standalone
//! ABI v1, 0 imports, 15 function exports + `memory` / `__data_end` /
//! `__heap_base`). The style kernel is embedded into this crate as an rlib
//! in a later integration step; until then this module only pins the
//! namespace export-name list and its capability bit.

/// Capability bit set in `air_core_capabilities()` once this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_STYLE;

/// The 15 `air_style_*` exports that the unified core must preserve verbatim.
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
