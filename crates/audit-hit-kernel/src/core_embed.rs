//! Embedding contract for linking this kernel into a shared core `cdylib`
//! under core ABI v2 (M199 §4).
//!
//! Standalone builds (default features) expose the eleven `air_hit_*`
//! `#[no_mangle]` functions from [`crate::wasm_abi`]: 11 functions +
//! `memory` / `__data_end` / `__heap_base` = 14 exports, 0 imports. This
//! module defines no `#[no_mangle]` symbols and no `static mut`; session
//! state lives in the thread-local `RefCell` tables in `wasm_abi` and input
//! staging in the per-namespace thread-local `Vec<u32>` (no `CoreArena` slot
//! change).
//!
//! Linking into `crates/audit-core` before the core ABI v2 cutover uses
//! `default-features = false`: the `wasm-abi` feature is off, `wasm_abi` is
//! not compiled, [`init`] is a no-op returning [`crate::STATUS_OK`], and the
//! core v1 module leaks 0 exports. The v2 cutover enables `wasm-abi` and
//! calls [`init`] alongside the other namespace initializers.

/// Prefix shared by every function export of this namespace.
pub const NAMESPACE_PREFIX: &str = "air_hit_";
/// Namespace ABI version returned by `air_hit_abi_version` (1).
pub const ABI_VERSION: u32 = crate::AIR_HIT_ABI_VERSION;
/// Number of `#[no_mangle]` `air_hit_*` function exports.
pub const EXPORT_FUNCTION_COUNT: usize = 11;
/// Total standalone module exports: 11 functions + `memory`, `__data_end`,
/// `__heap_base`.
pub const WASM_EXPORT_COUNT: usize = 14;
/// Imports required by the module (none).
pub const WASM_IMPORT_COUNT: usize = 0;
/// Non-function exports supplied by the wasm linker for every cdylib.
pub const NON_FUNCTION_EXPORT_NAMES: [&str; 3] = ["memory", "__data_end", "__heap_base"];

/// Sorted names of the eleven `air_hit_*` function exports.
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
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

/// One resolved ABI export: its symbol name and the address of the matching
/// `extern "C"` function in the linked module.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExportSymbol {
    pub name: &'static str,
    pub address: usize,
}

#[cfg(feature = "wasm-abi")]
pub use wasm_abi_symbols::export_symbols;

#[cfg(feature = "wasm-abi")]
mod wasm_abi_symbols {
    use super::{ExportSymbol, EXPORT_FUNCTION_COUNT};
    use crate::wasm_abi;

    /// Addresses of all eleven `air_hit_*` exports in
    /// [`EXPORT_FUNCTION_NAMES`] order.
    pub fn export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT] {
        [
            ExportSymbol {
                name: "air_hit_abi_version",
                address: wasm_abi::air_hit_abi_version as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_hit_count",
                address: wasm_abi::air_hit_hit_count as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_hits_ptr",
                address: wasm_abi::air_hit_hits_ptr as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_input_ensure",
                address: wasm_abi::air_hit_input_ensure as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_last_status",
                address: wasm_abi::air_hit_last_status as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_path_count",
                address: wasm_abi::air_hit_path_count as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_path_ptr",
                address: wasm_abi::air_hit_path_ptr as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_session_free",
                address: wasm_abi::air_hit_session_free as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_session_new",
                address: wasm_abi::air_hit_session_new as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_set_scene",
                address: wasm_abi::air_hit_set_scene as *const () as usize,
            },
            ExportSymbol {
                name: "air_hit_test",
                address: wasm_abi::air_hit_test as *const () as usize,
            },
        ]
    }
}

/// Idempotent initializer for an embedding cdylib with `wasm-abi` enabled:
/// touches the thread-local session table, observes the export table so all
/// eleven `air_hit_*` symbols stay live through LTO/wasm section GC, and
/// returns [`crate::STATUS_OK`]. Without the feature (linking into the core
/// v1 module) it is a no-op returning [`crate::STATUS_OK`].
#[cfg(feature = "wasm-abi")]
pub fn init() -> u32 {
    crate::wasm_abi::ensure_thread_local_state();
    let symbols = export_symbols();
    core::hint::black_box(symbols.as_ptr());
    crate::STATUS_OK
}

/// No-op initializer used when the crate is linked with
/// `default-features = false` (0 exports leaked into an embedding module).
#[cfg(not(feature = "wasm-abi"))]
pub fn init() -> u32 {
    crate::STATUS_OK
}
