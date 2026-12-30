//! Safe embedding API for linking the style kernel as an rlib into
//! `crates/audit-core` (and for native Rust callers).
//!
//! The standalone wasm ABI (`crate::abi`) exposes 15 `air_style_*` functions
//! over linear memory (17 with the default-off `abi-v3` handoff-producer
//! feature, which adds `air_style_publish_segments` and
//! `air_style_segment_id`; 18 with the default-off `content-info` feature,
//! which adds `air_style_content_count`, `air_style_content_ptr` and
//! `air_style_content_len`; 20 with both). When this crate is linked into `audit-core`
//! as an rlib, those `#[no_mangle]` symbols are folded into the embedding
//! cdylib and share its single memory. All mutable state lives in crate-local
//! thread-local state (the `SESSIONS` `RefCell` and the `audit-arena`
//! singleton's Style slot; see `abi`), so linking cannot introduce duplicate
//! or aliasing global symbols; on the single-threaded `wasm32-unknown-unknown`
//! target the semantics match the prior global state.
//!
//! Embedders should call [`init`] once at startup (idempotent). [`force_link`]
//! keeps every ABI entry point referenced so the linker retains the exported
//! symbols in the embedding cdylib. The helpers below mirror the ABI status
//! contract without raw pointers and return owned data, so they can be
//! interleaved across sessions; [`KernelSession`] is the fully session-owned
//! reentrant API for Rust callers that do not need handle indirection.

pub use crate::KernelSession;
pub use crate::{
    ABI_VERSION, STATUS_BAD_HANDLE, STATUS_HANDOFF_ERROR_BASE, STATUS_INPUT_MISALIGNED,
    STATUS_OK, STATUS_OUT_OF_BOUNDS, STATUS_OUTPUT_GENERATION_OVERFLOW, STATUS_OUTPUT_NOT_RESOLVED,
    STATUS_RULES_NOT_SET, STATUS_TREE_NOT_SET, TREE_ERROR_BASE,
};

use crate::abi;

/// Names of the `air_style_*` functions exported by the standalone wasm
/// module.
///
/// Default features: 15 functions (the other 3 of the 18 module exports —
/// `memory`, `__data_end`, `__heap_base` — are emitted by the wasm linker).
/// With the default-off `abi-v3` feature: 17 functions (20 module exports),
/// adding `air_style_publish_segments` and `air_style_segment_id`. With the
/// default-off `content-info` feature (M252): 18 functions (21 module
/// exports), adding `air_style_content_count`, `air_style_content_ptr` and
/// `air_style_content_len`; with both features: 20 functions (23 module
/// exports).
#[cfg(all(not(feature = "abi-v3"), not(feature = "content-info")))]
pub const ABI_FUNCTION_EXPORTS: [&str; 15] = [
    "air_style_abi_version",
    "air_style_session_new",
    "air_style_session_free",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_register_rules",
    "air_style_set_tree",
    "air_style_resolve",
    "air_style_node_count",
    "air_style_styles_ptr",
    "air_style_errors_ptr",
    "air_style_recomputed_count",
    "air_style_side_bytes_ptr",
    "air_style_side_bytes_len",
    "air_style_side_row_count",
];

/// Names of the 17 `air_style_*` functions exported with `abi-v3` (20 wasm
/// module exports including `memory`, `__data_end` and `__heap_base`).
#[cfg(all(feature = "abi-v3", not(feature = "content-info")))]
pub const ABI_FUNCTION_EXPORTS: [&str; 17] = [
    "air_style_abi_version",
    "air_style_session_new",
    "air_style_session_free",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_register_rules",
    "air_style_set_tree",
    "air_style_resolve",
    "air_style_node_count",
    "air_style_styles_ptr",
    "air_style_errors_ptr",
    "air_style_recomputed_count",
    "air_style_side_bytes_ptr",
    "air_style_side_bytes_len",
    "air_style_side_row_count",
    "air_style_publish_segments",
    "air_style_segment_id",
];

/// Names of the 18 `air_style_*` functions exported with `content-info`
/// (21 wasm module exports including `memory`, `__data_end`, `__heap_base`).
#[cfg(all(not(feature = "abi-v3"), feature = "content-info"))]
pub const ABI_FUNCTION_EXPORTS: [&str; 18] = [
    "air_style_abi_version",
    "air_style_session_new",
    "air_style_session_free",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_register_rules",
    "air_style_set_tree",
    "air_style_resolve",
    "air_style_node_count",
    "air_style_styles_ptr",
    "air_style_errors_ptr",
    "air_style_recomputed_count",
    "air_style_side_bytes_ptr",
    "air_style_side_bytes_len",
    "air_style_side_row_count",
    "air_style_content_count",
    "air_style_content_ptr",
    "air_style_content_len",
];

/// Names of the 20 `air_style_*` functions exported with `abi-v3` +
/// `content-info` (23 wasm module exports including `memory`, `__data_end`,
/// `__heap_base`).
#[cfg(all(feature = "abi-v3", feature = "content-info"))]
pub const ABI_FUNCTION_EXPORTS: [&str; 20] = [
    "air_style_abi_version",
    "air_style_session_new",
    "air_style_session_free",
    "air_style_input_ensure",
    "air_style_input_ptr",
    "air_style_register_rules",
    "air_style_set_tree",
    "air_style_resolve",
    "air_style_node_count",
    "air_style_styles_ptr",
    "air_style_errors_ptr",
    "air_style_recomputed_count",
    "air_style_side_bytes_ptr",
    "air_style_side_bytes_len",
    "air_style_side_row_count",
    "air_style_content_count",
    "air_style_content_ptr",
    "air_style_content_len",
    "air_style_publish_segments",
    "air_style_segment_id",
];

/// Idempotent initialization hook for embedders.
///
/// Touches the thread-local state holder and retains the `air_style_*` ABI
/// symbols via [`force_link`]. Safe to call from every thread; each thread
/// gets its own session table and input scratch.
pub fn init() {
    abi::touch_state();
    force_link();
}

/// Keep every `#[no_mangle] air_style_*` export reachable from the linked
/// artifact. Calling [`init`] invokes this; calling it directly is also safe
/// and idempotent.
pub fn force_link() {
    let symbols: [usize; 15] = [
        abi::air_style_abi_version as *const () as usize,
        abi::air_style_session_new as *const () as usize,
        abi::air_style_session_free as *const () as usize,
        abi::air_style_input_ensure as *const () as usize,
        abi::air_style_input_ptr as *const () as usize,
        abi::air_style_register_rules as *const () as usize,
        abi::air_style_set_tree as *const () as usize,
        abi::air_style_resolve as *const () as usize,
        abi::air_style_node_count as *const () as usize,
        abi::air_style_styles_ptr as *const () as usize,
        abi::air_style_errors_ptr as *const () as usize,
        abi::air_style_recomputed_count as *const () as usize,
        abi::air_style_side_bytes_ptr as *const () as usize,
        abi::air_style_side_bytes_len as *const () as usize,
        abi::air_style_side_row_count as *const () as usize,
    ];
    let _ = core::hint::black_box(symbols);
    #[cfg(feature = "abi-v3")]
    {
        let extra: [usize; 2] = [
            abi::air_style_publish_segments as *const () as usize,
            abi::air_style_segment_id as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
    #[cfg(feature = "content-info")]
    {
        let extra: [usize; 3] = [
            abi::air_style_content_count as *const () as usize,
            abi::air_style_content_ptr as *const () as usize,
            abi::air_style_content_len as *const () as usize,
        ];
        let _ = core::hint::black_box(extra);
    }
}

/// ABI version (`air_style_abi_version()`).
pub fn abi_version() -> u32 {
    ABI_VERSION
}

/// Create a session, returning its 1-based handle (never 0).
pub fn session_new() -> u32 {
    abi::air_style_session_new()
}

/// Free a session handle. Returns `true` when a live session was released;
/// handle 0 and already-freed handles return `false` without side effects.
pub fn session_free(handle: u32) -> bool {
    abi::session_free(handle)
}

/// Decode and install an APR1 v1 rule table for `handle`.
///
/// Returns `0` on success, `1..=9` for APR1 decode errors (atomic: previous
/// rules stay) and `10` for a bad handle. The borrowed `bytes` slice is
/// decoded in place (no owned `Vec<u8>` input copy); the raw pointer ABI
/// ([`crate::abi::air_style_register_rules`]) requires blobs to live inside
/// the shared `audit-arena` Style slot window (M212).
pub fn register_rules(handle: u32, bytes: &[u8]) -> u32 {
    abi::register_rules_bytes(handle, bytes)
}

/// Decode and install an AST1 tree snapshot for `handle`.
///
/// Returns `0` on success, `100 + tree error` (`101..=108`) for AST1 decode
/// errors (atomic: previous tree stays) and `10` for a bad handle. The
/// borrowed `bytes` slice is decoded in place; the raw pointer ABI
/// ([`crate::abi::air_style_set_tree`]) requires blobs to live inside the
/// shared `audit-arena` Style slot window (M212).
pub fn set_tree(handle: u32, bytes: &[u8]) -> u32 {
    abi::set_tree_bytes(handle, bytes)
}

/// Run the cascade and emit records/side tables. Returns `0` on success,
/// `10` bad handle, `20` rules not set, `21` tree not set.
pub fn resolve(handle: u32) -> u32 {
    abi::air_style_resolve(handle)
}

/// Number of node record rows (`node_count` in the ABI; zero for bad handles).
pub fn node_count(handle: u32) -> u32 {
    abi::air_style_node_count(handle)
}

/// Number of elements successfully emitted (zero for bad handles).
pub fn recomputed_count(handle: u32) -> u32 {
    abi::air_style_recomputed_count(handle)
}

/// Length in bytes of the UST1 side-table stream (zero for bad handles).
pub fn side_bytes_len(handle: u32) -> u32 {
    abi::air_style_side_bytes_len(handle)
}

/// Row count for side-table `kind` 0..11 (zero for bad handles or out-of-range
/// kinds or before `resolve`).
pub fn side_row_count(handle: u32, kind: u32) -> u32 {
    abi::air_style_side_row_count(handle, kind)
}

/// Copy of the 128-word StyleRecord rows, or `None` for a bad handle.
pub fn records(handle: u32) -> Option<Vec<[u32; 128]>> {
    abi::with_session_ref(handle, |session| session.records().to_vec())
}

/// Copy of the per-node row error codes, or `None` for a bad handle.
pub fn errors(handle: u32) -> Option<Vec<u32>> {
    abi::with_session_ref(handle, |session| session.errors().to_vec())
}

/// Copy of the UST1 side-table stream, or `None` for a bad handle.
pub fn side_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.side_bytes_le())
}

/// Number of `SCT1` content rows (`content-info`; equals `node_count` after a
/// successful `resolve`, zero before resolve or for a bad handle).
#[cfg(feature = "content-info")]
pub fn content_count(handle: u32) -> u32 {
    abi::air_style_content_count(handle)
}

/// Length in bytes of the `SCT1` content table (`content-info`; zero before
/// resolve or for a bad handle).
#[cfg(feature = "content-info")]
pub fn content_len(handle: u32) -> u32 {
    abi::air_style_content_len(handle)
}

/// Copy of the `SCT1` v1 content table, or `None` for a bad handle (empty
/// before a successful `resolve`).
#[cfg(feature = "content-info")]
pub fn content_bytes(handle: u32) -> Option<Vec<u8>> {
    abi::with_session_ref(handle, |session| session.content_bytes().to_vec())
}

/// Publish the session outputs as `STYLE_ROWS` / `STYLE_UST1` handoff
/// segments (`abi-v3`; status semantics of
/// [`crate::abi::air_style_publish_segments`]).
#[cfg(feature = "abi-v3")]
pub fn publish_segments(handle: u32) -> u32 {
    abi::air_style_publish_segments(handle)
}

/// Current live segment id for `kind` (`1` STYLE_ROWS, `2` STYLE_UST1; `0`
/// when none/stale/released/invalid) (`abi-v3`).
#[cfg(feature = "abi-v3")]
pub fn segment_id(handle: u32, kind: u32) -> u32 {
    abi::air_style_segment_id(handle, kind)
}
