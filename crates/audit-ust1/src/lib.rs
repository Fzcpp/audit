//! audit-ust1 — UST1 unified side-table binary codec (M112 Stage 0).
//!
//! Dependency-free, wasm-compatible implementation of the UST1 stream:
//! 16-word header, 12-entry table directory, 12 canonical side tables,
//! validated UTF-8 string pool, FNV-1a checksum, strict fail-closed
//! decode/validate and deterministic canonical sort/dedup.
//!
//! See `README.md` for the complete binary layout and field order.

// `#[no_mangle]` in `wasm_abi` counts as unsafe code under the `unsafe_code`
// lint, so the crate denies `unsafe` everywhere and allows the lint only on
// that export module (which contains no unsafe blocks or raw-pointer reads).
#![deny(unsafe_code)]

mod canonical;
pub mod checksum;
pub mod codec;
pub mod constants;
pub mod decode;
pub mod encode;
pub mod error;
pub mod types;
pub mod validate;
#[cfg(feature = "wasm-abi")]
#[allow(unsafe_code)]
pub mod wasm_abi;

pub use canonical::canonicalize;
pub use checksum::{compute_checksum, fnv1a32, update_checksum};
pub use codec::{
    encode_row_words, grid_tracks_field_mask, text_extras_field_mask, SideRowRef,
};
pub use constants::*;
pub use decode::{decode, decode_clearable, decode_with_header, validate_bytes};
pub use encode::{encode, encode_canonical};
pub use error::Ust1Error;
pub use types::*;
pub use validate::validate_document;
