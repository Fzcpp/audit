//! Animation/transition namespace (`air_anim_*`, 12 exports) linked from
//! `audit-anim-kernel` as an `rlib` dependency under Cargo feature `abi-v2`
//! (core ABI v2, M199 §6, M211).
//!
//! Export contract source: `crates/audit-anim-kernel/src/wasm_abi.rs`
//! (standalone namespace ABI v1, 0 imports, 12 function exports + `memory` /
//! `__data_end` / `__heap_base`). The kernel's `core_embed` module is
//! re-exported here; [`init`] retains all 12 C ABI exports through LTO and
//! wasm section GC.

pub use audit_anim_kernel::core_embed;

/// Capability bit set in `air_core_capabilities()` while this namespace is linked.
pub const CAPABILITY_BIT: u32 = crate::CAP_ANIM;

/// The 12 `air_anim_*` exports that the unified core preserves verbatim.
pub const EXPORT_NAMES: &[&str] = &[
    "air_anim_abi_version",
    "air_anim_input_ensure",
    "air_anim_last_status",
    "air_anim_sample",
    "air_anim_session_free",
    "air_anim_session_new",
    "air_anim_set_keyframes",
    "air_anim_set_side_tables",
    "air_anim_side_tables_ptr",
    "air_anim_side_tables_word_count",
    "air_anim_styles_count",
    "air_anim_styles_ptr",
];

/// Initialize the embedded animation kernel and retain its 12 C ABI exports.
///
/// Delegates to [`core_embed::init`]; idempotent and returns `0` (`STATUS_OK`).
pub fn init() -> u32 {
    core_embed::init()
}
