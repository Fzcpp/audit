//! SVG namespace (`air_svg_*`, 9 exports) linked from `audit-svg-kernel` as
//! an `rlib` dependency under Cargo feature `abi-v2` (core ABI v2, M199 §5,
//! M211).
//!
//! Export contract source: `crates/audit-svg-kernel/src/wasm_abi.rs`
//! (standalone namespace ABI v1, 0 imports, 9 function exports + `memory` /
//! `__data_end` / `__heap_base`). The kernel's `core_embed` module is
//! re-exported here; [`init`] touches the thread-local session/staging state
//! and retains all 9 C ABI exports through LTO and wasm section GC.

pub use audit_svg_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_SVG;

/// The 9 `air_svg_*` exports that the unified core preserves verbatim.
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

/// Initialize the embedded SVG kernel and retain its 9 C ABI exports.
///
/// Delegates to [`core_embed::init`]; idempotent.
pub fn init() {
    core_embed::init()
}
