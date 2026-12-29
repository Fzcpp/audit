//! Minimal wasm C ABI exposing the UST1 codec to cross-language parity tests.
//!
//! Byte-stream in/out over a shared staging buffer: the host stages a UST1
//! stream with [`ust1_input_ensure_capacity`] plus a write through the wasm
//! `memory` export, invokes one operation with the staged byte length, and
//! reads the result from the output buffer or the last error. No imports, no
//! `unsafe` (`#![forbid(unsafe_code)]` stays in force: the staged `Vec<u8>`
//! owns its memory and is read through its safe slice API), no panics across
//! FFI. Nothing here is wired into the runtime; the exports exist solely so
//! Node tests can drive the Rust codec against the JS UST1 mirror
//! (`src/air-contracts/ust1-codec.mjs`).
//!
//! Status codes per export:
//! - `ust1_encode`: `0` ok, `1` codec error (see error buffer), `2` invalid arg.
//! - `ust1_decode`: `0` ok, `1` codec error, `2` invalid arg.
//! - `ust1_decode_clearable`: `0` decoded, `1` cleared (empty stream),
//!   `2` codec error, `3` invalid arg.
//!
//! `ust1_encode(input_len, canonical)` decodes the staged stream and re-encodes
//! it: `canonical = 0` writes the document in stream order (flags bit0 clear,
//! byte-identical to the input for any encoder-produced non-canonical stream);
//! `canonical = 1` runs `encode_canonical` (sorted/deduped rows + strings,
//! remapped references, flags bit0 set).

use std::cell::{Cell, RefCell};

use crate::constants::UST1_MAX_WORDS;
use crate::decode::{decode, decode_clearable};
use crate::encode::{encode, encode_canonical};
use crate::error::Ust1Error;

/// ABI version returned by [`ust1_abi_version`].
pub const UST1_ABI_VERSION: u32 = 1;

pub const UST1_STATUS_OK: i32 = 0;
pub const UST1_STATUS_ERROR: i32 = 1;
pub const UST1_STATUS_INVALID_ARGUMENT: i32 = 2;
/// `ust1_decode_clearable` status for an empty stream (`Ok(None)`).
pub const UST1_STATUS_CLEARED: i32 = 1;
pub const UST1_STATUS_CLEARABLE_ERROR: i32 = 2;
pub const UST1_STATUS_CLEARABLE_INVALID_ARGUMENT: i32 = 3;

/// Staging cap: the largest valid UST1 stream (`UST1_MAX_WORDS` u32 words).
pub const MAX_STAGE_BYTES: u64 = (UST1_MAX_WORDS as u64) * 4;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
    static LAST_ERROR_CLASS: Cell<u32> = const { Cell::new(0) };
}

/// Stable numeric class per [`Ust1Error`] variant (`0` = no error), in
/// `error.rs` declaration order starting at `1`. Kept in sync with the
/// `RUST_ERROR_CLASS_NAMES` table in
/// `test/air-ust1/ust1-rust-js-parity.test.mjs`.
pub fn error_class(err: &Ust1Error) -> u32 {
    match err {
        Ust1Error::EmptyStream => 1,
        Ust1Error::UnalignedLength(_) => 2,
        Ust1Error::TruncatedHeader => 3,
        Ust1Error::Truncated { .. } => 4,
        Ust1Error::TruncatedTableDirectory => 5,
        Ust1Error::BadMagic(_) => 6,
        Ust1Error::UnsupportedVersion(_) => 7,
        Ust1Error::UnsupportedSchemaRev(_) => 8,
        Ust1Error::UnsupportedStyleSchemaRev(_) => 9,
        Ust1Error::UnknownFlags(_) => 10,
        Ust1Error::StringPoolFlagMismatch => 11,
        Ust1Error::ReservedWordNonZero { .. } => 12,
        Ust1Error::WordCountOverflow { .. } => 13,
        Ust1Error::TotalWordsMismatch { .. } => 14,
        Ust1Error::BadTableCount(_) => 15,
        Ust1Error::BadTableDirOffset(_) => 16,
        Ust1Error::BadTableDirWords(_) => 17,
        Ust1Error::BadTableKind { .. } => 18,
        Ust1Error::UnsupportedTableVersion { .. } => 19,
        Ust1Error::UnknownFieldMask { .. } => 20,
        Ust1Error::NonCanonicalFieldMask { .. } => 21,
        Ust1Error::RowCountLimit { .. } => 22,
        Ust1Error::RowCountOverflow { .. } => 23,
        Ust1Error::RowsOffsetMismatch { .. } => 24,
        Ust1Error::StringPoolOffsetMismatch { .. } => 25,
        Ust1Error::StringPoolSizeMismatch { .. } => 26,
        Ust1Error::StringCountMismatch { .. } => 27,
        Ust1Error::StringOffsetsNotMonotonic { .. } => 28,
        Ust1Error::StringOffsetOutOfBounds { .. } => 29,
        Ust1Error::StringPoolPaddingNonZero => 30,
        Ust1Error::InvalidUtf8 { .. } => 31,
        Ust1Error::DuplicateString { .. } => 32,
        Ust1Error::StringsNotSorted { .. } => 33,
        Ust1Error::NonFiniteF32 { .. } => 34,
        Ust1Error::NonCanonicalNegativeZero { .. } => 35,
        Ust1Error::InvalidBool { .. } => 36,
        Ust1Error::InvalidEnum { .. } => 37,
        Ust1Error::InvalidRef { .. } => 38,
        Ust1Error::LimitExceeded { .. } => 39,
        Ust1Error::InvalidValue { .. } => 40,
        Ust1Error::DuplicateRow { .. } => 41,
        Ust1Error::RowsNotSorted { .. } => 42,
        Ust1Error::ChecksumMismatch { .. } => 43,
        Ust1Error::TrailingWords { .. } => 44,
    }
}

fn clear_error() {
    LAST_ERROR.with(|cell| cell.borrow_mut().clear());
    LAST_ERROR_CLASS.with(|cell| cell.set(0));
}

fn set_error(err: &Ust1Error) {
    LAST_ERROR.with(|cell| *cell.borrow_mut() = err.to_string());
    LAST_ERROR_CLASS.with(|cell| cell.set(error_class(err)));
}

fn clear_output() {
    OUTPUT.with(|cell| cell.borrow_mut().clear());
}

fn set_output(bytes: Vec<u8>) {
    OUTPUT.with(|cell| *cell.borrow_mut() = bytes);
}

fn with_staged<R>(input_len: u32, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
    INPUT.with(|cell| {
        let staged = cell.borrow();
        let len = input_len as usize;
        if len > staged.len() {
            return None;
        }
        Some(f(&staged[..len]))
    })
}

/// Grow the shared input staging buffer to at least `bytes` bytes and return
/// its pointer in wasm linear memory. Returns null above [`MAX_STAGE_BYTES`]
/// or when the allocation cannot be reserved. The buffer is zero-initialized
/// when it grows; callers overwrite the bytes they stage.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_input_ensure_capacity(bytes: u32) -> *mut u8 {
    let total = bytes as u64;
    if total > MAX_STAGE_BYTES {
        return std::ptr::null_mut();
    }
    let want = bytes as usize;
    INPUT.with(|cell| {
        let mut staged = cell.borrow_mut();
        if staged.len() < want {
            let additional = want - staged.len();
            if staged.try_reserve(additional).is_err() {
                return std::ptr::null_mut();
            }
            staged.resize(want, 0);
        }
        staged.as_mut_ptr()
    })
}

/// Current staged input capacity in bytes.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_input_capacity() -> u32 {
    INPUT.with(|cell| cell.borrow().len() as u32)
}

/// Pointer to the output buffer produced by the last successful
/// `ust1_encode`, or null when the output is empty.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_output_ptr() -> *const u8 {
    OUTPUT.with(|cell| {
        let out = cell.borrow();
        if out.is_empty() {
            std::ptr::null()
        } else {
            out.as_ptr()
        }
    })
}

/// Byte length of the output buffer.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_output_len() -> u32 {
    OUTPUT.with(|cell| cell.borrow().len() as u32)
}

/// Pointer to the last error message (UTF-8 `Display` of the `Ust1Error`), or
/// null when no error is recorded.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_error_ptr() -> *const u8 {
    LAST_ERROR.with(|cell| {
        let message = cell.borrow();
        if message.is_empty() {
            std::ptr::null()
        } else {
            message.as_ptr()
        }
    })
}

/// Byte length of the last error message.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_error_len() -> u32 {
    LAST_ERROR.with(|cell| cell.borrow().len() as u32)
}

/// Stable numeric error class of the last error (`0` when none).
#[unsafe(no_mangle)]
pub extern "C" fn ust1_error_class() -> u32 {
    LAST_ERROR_CLASS.with(|cell| cell.get())
}

#[unsafe(no_mangle)]
pub extern "C" fn ust1_abi_version() -> u32 {
    UST1_ABI_VERSION
}

/// Decode the staged `input_len` bytes and re-encode them (`canonical = 0`
/// preserves stream order, `canonical = 1` emits the canonical form).
#[unsafe(no_mangle)]
pub extern "C" fn ust1_encode(input_len: u32, canonical: u32) -> i32 {
    if canonical > 1 {
        clear_output();
        clear_error();
        return UST1_STATUS_INVALID_ARGUMENT;
    }
    let outcome = with_staged(input_len, |bytes| {
        decode(bytes).and_then(|doc| {
            if canonical == 1 {
                encode_canonical(&doc)
            } else {
                encode(&doc)
            }
        })
    });
    match outcome {
        None => {
            clear_output();
            clear_error();
            UST1_STATUS_INVALID_ARGUMENT
        }
        Some(Ok(out)) => {
            clear_error();
            set_output(out);
            UST1_STATUS_OK
        }
        Some(Err(err)) => {
            clear_output();
            set_error(&err);
            UST1_STATUS_ERROR
        }
    }
}

/// Strictly decode and validate the staged `input_len` bytes without writing
/// an output stream.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_decode(input_len: u32) -> i32 {
    let outcome = with_staged(input_len, decode);
    match outcome {
        None => {
            clear_output();
            clear_error();
            UST1_STATUS_INVALID_ARGUMENT
        }
        Some(Ok(_doc)) => {
            clear_output();
            clear_error();
            UST1_STATUS_OK
        }
        Some(Err(err)) => {
            clear_output();
            set_error(&err);
            UST1_STATUS_ERROR
        }
    }
}

/// Decode with clear semantics: an empty staged stream maps to
/// `UST1_STATUS_CLEARED`, any non-empty malformed input stays an error.
#[unsafe(no_mangle)]
pub extern "C" fn ust1_decode_clearable(input_len: u32) -> i32 {
    let outcome = with_staged(input_len, decode_clearable);
    match outcome {
        None => {
            clear_output();
            clear_error();
            UST1_STATUS_CLEARABLE_INVALID_ARGUMENT
        }
        Some(Ok(None)) => {
            clear_output();
            clear_error();
            UST1_STATUS_CLEARED
        }
        Some(Ok(Some(_doc))) => {
            clear_output();
            clear_error();
            UST1_STATUS_OK
        }
        Some(Err(err)) => {
            clear_output();
            set_error(&err);
            UST1_STATUS_CLEARABLE_ERROR
        }
    }
}
