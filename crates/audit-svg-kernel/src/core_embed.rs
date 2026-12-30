//! Embedding contract for linking `audit-svg-kernel` into a shared core
//! `cdylib` (for example `crates/audit-core` when core ABI v2 adopts the
//! `air_svg_*` namespace from M199 §5).
//!
//! Call [`init`] (or [`force_link`]) once from a reachable host entry point so
//! LTO and wasm section GC keep all 9 `#[no_mangle] air_svg_*` exports. This
//! module defines no `#[no_mangle]` statics, no allocator and no panic
//! handler; session state lives in the thread-local `SESSIONS` table in
//! `lib.rs`, and input staging lives in the thread-local staging `Vec` in
//! `wasm_abi`. Embedders supply the single `memory` / `__data_end` /
//! `__heap_base` trio.

use crate::wasm_abi;

/// Prefix shared by every C ABI export owned by this crate.
pub const NAMESPACE_PREFIX: &str = "air_svg_";
/// Namespace ABI version returned by `air_svg_abi_version` (M199 §5: 1).
pub const ABI_VERSION: u32 = crate::ABI_VERSION;
/// Core ABI v2 capability bit for this namespace (M199 §1.1: `CAP_SVG 0x200`).
pub const CAPABILITY_BIT: u32 = crate::CAP_SVG;
/// Number of `#[no_mangle]` `air_svg_*` function exports.
pub const EXPORT_FUNCTION_COUNT: usize = 9;
/// Total exports of the standalone module: 9 functions + `memory`,
/// `__data_end`, `__heap_base`.
pub const STANDALONE_WASM_EXPORT_COUNT: usize = EXPORT_FUNCTION_COUNT + 3;
/// Imports required by the module (none).
pub const WASM_IMPORT_COUNT: usize = 0;
/// Non-function exports supplied by the wasm linker for every cdylib.
pub const NON_FUNCTION_EXPORT_NAMES: [&str; 3] = ["memory", "__data_end", "__heap_base"];

/// Sorted names of the 9 `air_svg_*` function exports (M199 §5 order).
pub const EXPORT_FUNCTION_NAMES: [&str; EXPORT_FUNCTION_COUNT] = [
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

/// Alias kept for the M199 wording ("EXPORT_NAMES/force_link/init").
pub const EXPORTS: [&str; EXPORT_FUNCTION_COUNT] = EXPORT_FUNCTION_NAMES;

/// Sorted names of the 6 additive `air_svg_query_*` exports compiled when the
/// `svg-query` Cargo feature is on (M393 SVG-1 query slice). The frozen
/// 9-export core contract above is unchanged.
#[cfg(feature = "svg-query")]
pub const QUERY_EXPORT_FUNCTION_COUNT: usize = 6;
#[cfg(feature = "svg-query")]
pub const QUERY_EXPORT_FUNCTION_NAMES: [&str; QUERY_EXPORT_FUNCTION_COUNT] = [
    "air_svg_query_abi_version",
    "air_svg_query_input_ensure",
    "air_svg_query_last_status",
    "air_svg_query_output_len",
    "air_svg_query_output_ptr",
    "air_svg_query_run",
];

/// Idempotent initialization hook for embedders.
pub fn init() {
    wasm_abi::touch_state();
    force_link();
}

/// Keep every `#[no_mangle] air_svg_*` export reachable from the linked
/// artifact. Idempotent and safe to call directly.
pub fn force_link() {
    let symbols: [usize; EXPORT_FUNCTION_COUNT] = [
        wasm_abi::air_svg_abi_version as *const () as usize,
        wasm_abi::air_svg_input_ensure as *const () as usize,
        wasm_abi::air_svg_last_status as *const () as usize,
        wasm_abi::air_svg_output_len as *const () as usize,
        wasm_abi::air_svg_output_ptr as *const () as usize,
        wasm_abi::air_svg_serialize as *const () as usize,
        wasm_abi::air_svg_session_free as *const () as usize,
        wasm_abi::air_svg_session_new as *const () as usize,
        wasm_abi::air_svg_set_input as *const () as usize,
    ];
    let _ = core::hint::black_box(symbols);
}

/// Keep the additive `air_svg_query_*` exports reachable when the `svg-query`
/// feature is enabled on a linked rlib. No-op (not compiled) otherwise.
#[cfg(feature = "svg-query")]
pub fn force_link_query() {
    let symbols: [usize; QUERY_EXPORT_FUNCTION_COUNT] = [
        wasm_abi::air_svg_query_abi_version as *const () as usize,
        wasm_abi::air_svg_query_input_ensure as *const () as usize,
        wasm_abi::air_svg_query_last_status as *const () as usize,
        wasm_abi::air_svg_query_output_len as *const () as usize,
        wasm_abi::air_svg_query_output_ptr as *const () as usize,
        wasm_abi::air_svg_query_run as *const () as usize,
    ];
    let _ = core::hint::black_box(symbols);
}

/// ABI version (`air_svg_abi_version()`).
pub fn abi_version() -> u32 {
    crate::ABI_VERSION
}

/// Create a session handle (0 on failure, never a live handle 0).
pub fn session_new() -> u32 {
    wasm_abi::air_svg_session_new()
}

/// Free a session handle; false for handle 0 / already-freed handles.
pub fn session_free(handle: u32) -> bool {
    wasm_abi::air_svg_session_free(handle) == crate::STATUS_OK
}

/// Decode + validate an SVG1 word stream into a safe [`crate::Svg1Doc`].
pub fn decode_words(words: &[u32]) -> Result<crate::Svg1Doc, crate::SvgError> {
    crate::decode_svg1(words).map_err(crate::SvgError::Decode)
}

/// Serialize a decoded SVG1 document to standalone UTF-8 markup.
pub fn serialize(doc: &crate::Svg1Doc) -> Result<String, crate::SvgError> {
    crate::serialize_doc(doc).map_err(crate::SvgError::Serialize)
}
