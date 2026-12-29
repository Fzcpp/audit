//! Embedding contract for linking this kernel into a shared core `cdylib`
//! (core ABI v2 Phase 6/4d, `air_anim_*` namespace, CAP_ANIM 0x400).
//!
//! The `air_anim_*` C ABI exports live in [`crate::wasm_abi`] behind the
//! default-on `wasm-abi` Cargo feature (standalone builds keep it on; an
//! embedding core can turn it off and reference the export table through
//! [`EXPORT_FUNCTION_NAMES`] / [`init`]). This module defines no
//! `#[no_mangle]` / `#[export_name]` symbols and no `static mut`; session
//! state lives in the thread-local `RefCell` table in `wasm_abi`, so linking
//! into a shared core cannot collide with `air_layout_*`, `air_style_*`,
//! `air_render_*`, `fs_*` or `air_core_*` symbols.

pub use crate::session::KernelSession;

/// Prefix shared by every function export of this namespace.
pub const NAMESPACE_PREFIX: &str = "air_anim_";
/// Namespace ABI version returned by `air_anim_abi_version` (v1).
pub const ABI_VERSION: u32 = crate::ABI_VERSION;
/// Core capability bit for this namespace (`CAP_ANIM` in core ABI v2).
pub const CAPABILITY_BIT: u32 = crate::CAP_ANIM;
/// Number of `#[no_mangle]` `air_anim_*` function exports.
pub const EXPORT_FUNCTION_COUNT: usize = 12;
/// Total exports of the standalone module: 12 functions plus `memory`,
/// `__data_end` and `__heap_base`.
pub const WASM_EXPORT_COUNT: usize = 15;
/// Imports required by the module (none).
pub const WASM_IMPORT_COUNT: usize = 0;
/// Non-function exports supplied by the wasm linker for every cdylib.
pub const NON_FUNCTION_EXPORT_NAMES: [&str; 3] = ["memory", "__data_end", "__heap_base"];

/// Sorted names of the 12 `air_anim_*` function exports.
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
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

/// One resolved ABI export: its symbol name and the address of the matching
/// `extern "C"` function in the linked module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExportSymbol {
    pub name: &'static str,
    pub address: usize,
}

/// Addresses of all 12 `air_anim_*` exports in [`EXPORT_FUNCTION_NAMES`]
/// order (only available when the `wasm-abi` feature is on).
#[cfg(feature = "wasm-abi")]
pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
    use crate::wasm_abi as a;
    [
        ExportSymbol { name: "air_anim_abi_version", address: a::air_anim_abi_version as *const () as usize },
        ExportSymbol { name: "air_anim_input_ensure", address: a::air_anim_input_ensure as *const () as usize },
        ExportSymbol { name: "air_anim_last_status", address: a::air_anim_last_status as *const () as usize },
        ExportSymbol { name: "air_anim_sample", address: a::air_anim_sample as *const () as usize },
        ExportSymbol { name: "air_anim_session_free", address: a::air_anim_session_free as *const () as usize },
        ExportSymbol { name: "air_anim_session_new", address: a::air_anim_session_new as *const () as usize },
        ExportSymbol { name: "air_anim_set_keyframes", address: a::air_anim_set_keyframes as *const () as usize },
        ExportSymbol { name: "air_anim_set_side_tables", address: a::air_anim_set_side_tables as *const () as usize },
        ExportSymbol { name: "air_anim_side_tables_ptr", address: a::air_anim_side_tables_ptr as *const () as usize },
        ExportSymbol { name: "air_anim_side_tables_word_count", address: a::air_anim_side_tables_word_count as *const () as usize },
        ExportSymbol { name: "air_anim_styles_count", address: a::air_anim_styles_count as *const () as usize },
        ExportSymbol { name: "air_anim_styles_ptr", address: a::air_anim_styles_ptr as *const () as usize },
    ]
}

/// Keep every `air_anim_*` C ABI export live through LTO / wasm section GC.
#[cfg(feature = "wasm-abi")]
#[inline(never)]
pub fn force_link() {
    let symbols = export_symbols();
    let mut checksum = 0usize;
    for symbol in symbols {
        checksum = checksum.wrapping_add(symbol.address);
    }
    core::hint::black_box(checksum);
}

/// Initialize the embedded kernel's thread-local state (idempotent); returns
/// 0 (`STATUS_OK`). References all exports when the `wasm-abi` feature is on.
#[cfg(feature = "wasm-abi")]
#[inline(never)]
pub fn init() -> u32 {
    crate::wasm_abi::ensure_thread_local_state();
    force_link();
    crate::STATUS_OK
}

/// No-op initializer when the wasm ABI feature is disabled.
#[cfg(not(feature = "wasm-abi"))]
pub fn init() -> u32 {
    crate::STATUS_OK
}
