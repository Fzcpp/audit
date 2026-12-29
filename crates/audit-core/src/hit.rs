//! Hit-test namespace (`air_hit_*`, 11 exports) linked from
//! `audit-hit-kernel` as an `rlib` dependency under Cargo feature `abi-v2`
//! (core ABI v2, M199 §4, M211).
//!
//! Export contract source: `crates/audit-hit-kernel/src/wasm_abi.rs`
//! (standalone namespace ABI v1, 0 imports, 11 function exports +
//! `memory` / `__data_end` / `__heap_base`). The kernel's `core_embed` module
//! is re-exported here; [`init`] retains all 11 C ABI exports through LTO and
//! wasm section GC.

pub use audit_hit_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_HIT_TEST;

/// The 11 `air_hit_*` exports that the unified core preserves verbatim.
pub const EXPORT_NAMES: &[&str] = &[
    "air_hit_abi_version",
    "air_hit_hit_count",
    "air_hit_hits_ptr",
    "air_hit_input_ensure",
    "air_hit_last_status",
    "air_hit_path_count",
    "air_hit_path_ptr",
    "air_hit_session_free",
    "air_hit_session_new",
    "air_hit_set_scene",
    "air_hit_test",
];

/// Initialize the embedded hit-test kernel and retain its 11 C ABI exports.
///
/// Delegates to [`core_embed::init`]; idempotent and returns `0` (`STATUS_OK`).
pub fn init() -> u32 {
    core_embed::init()
}
