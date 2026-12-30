//! SVG namespace (`air_svg_*`, 9 exports by default under core ABI v2–v4;
//! 15 under Cargo feature `abi-v5`, which also enables the SVG kernel's
//! `svg-query` feature: 9 + 6 `air_svg_query_*` exports) linked from
//! `audit-svg-kernel` as an `rlib` dependency under Cargo feature `abi-v2`
//! (core ABI v2, M199 §5, M211).
//!
//! Export contract source: `crates/audit-svg-kernel/src/wasm_abi.rs`
//! (standalone namespace ABI v1, 0 imports, 9 function exports + `memory` /
//! `__data_end` / `__heap_base`; the default-off `svg-query` feature adds the
//! 6 `air_svg_query_*` exports). The kernel's `core_embed` module is
//! re-exported here; [`init`] touches the thread-local session/staging state
//! and retains all active C ABI exports through LTO and wasm section GC.

pub use audit_svg_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_SVG;

/// The 9 `air_svg_*` exports that the unified core preserves verbatim under
/// core ABI v2–v4.
#[cfg(not(feature = "abi-v5"))]
pub const EXPORT_NAMES: &[&str] = &[
    "air_svg_abi_version",
    "air_svg_input_ensure",
    "air_svg_last_status",
    "air_svg_output_len",
    "air_svg_output_ptr",
    "air_svg_serialize",
    "air_svg_session_free",
    "air_svg_session_new",
    "air_svg_set_input",
];

/// The 15 `air_svg_*` exports under core ABI v5: the 9 v2–v4 exports plus
/// the 6 M393 `svg-query` exports (`air_svg_query_abi_version`,
/// `air_svg_query_input_ensure`, `air_svg_query_last_status`,
/// `air_svg_query_output_len`, `air_svg_query_output_ptr`,
/// `air_svg_query_run`).
#[cfg(feature = "abi-v5")]
pub const EXPORT_NAMES: &[&str] = &[
    "air_svg_abi_version",
    "air_svg_input_ensure",
    "air_svg_last_status",
    "air_svg_output_len",
    "air_svg_output_ptr",
    "air_svg_query_abi_version",
    "air_svg_query_input_ensure",
    "air_svg_query_last_status",
    "air_svg_query_output_len",
    "air_svg_query_output_ptr",
    "air_svg_query_run",
    "air_svg_serialize",
    "air_svg_session_free",
    "air_svg_session_new",
    "air_svg_set_input",
];

/// Core ABI v5 feature capability bit for the 6 additive `air_svg_query_*`
/// exports (bit 20, `CAP_SVG_QUERY` 0x100000).
#[cfg(feature = "abi-v5")]
pub const QUERY_CAPABILITY_BIT: u32 = crate::CAP_SVG_QUERY;

/// Initialize the embedded SVG kernel and retain its active C ABI exports
/// (9 under core ABI v2–v4; 15 under core ABI v5, where the additive
/// `air_svg_query_*` exports are retained through the kernel's
/// `core_embed::force_link_query` hook).
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() {
    core_embed::init();
    #[cfg(feature = "abi-v5")]
    core_embed::force_link_query();
}
