//! M537 `inline-parse-ext` feature (default off): inline serialization slice
//! over the `inline-parse` thread-local entry list.
//!
//! Adds the 3 `air_style_inline_serialize_*` exports backed by
//! [`crate::inline::serialize_entries`] (the exact JS `serializeEntries` /
//! `cssText` getter oracle, including the 9-longhand `background` shorthand
//! synthesis when all background longhands are present with one priority):
//!
//! - `air_style_inline_serialize_entries() -> status` — serializes the current
//!   thread-local inline entry list (seeded by `air_style_inline_parse_css_text`
//!   or `air_style_inline_set_property`) into the thread-local result buffer.
//!   Returns `0` ok; `2` / `4` when the serializer rejects the entry list
//!   (bounded limit / malformed comma list); on failure the result buffer is
//!   cleared fail-closed and the status is recorded in both this export's
//!   error slot and `air_style_inline_error_code`.
//! - `air_style_inline_serialize_result_ptr() -> u32` — pointer to the UTF-8
//!   result bytes (`0` when empty; valid until the next inline call).
//! - `air_style_inline_serialize_result_len() -> u32` — byte length (`0` when
//!   empty).
//!
//! `air_style_inline_serialize_result_ptr() == 0 && _len() == 0` decodes to
//! the empty string `''` (empty entry list).
//!
//! `_replaceEntries` semantics need no new Rust export: JS clears the kernel
//! entry list via `air_style_inline_parse_css_text(0, 0)` (status `1` empty)
//! and applies each entry with `air_style_inline_set_property`, which already
//! performs shorthand expansion (`_expandForWrite`) and longhand validation
//! in the kernel; `air_style_inline_serialize_entries()` then yields the
//! canonical `cssText` for the same-value check.

use crate::inline::abi_state;
use crate::inline::{serialize_entries, INLINE_ERR_LIMIT, INLINE_OK};

/// Thread-local serialization result buffer state (bytes + last status).
struct SerializeState {
    bytes: Vec<u8>,
    error_code: u32,
}

impl Default for SerializeState {
    fn default() -> Self {
        SerializeState {
            bytes: Vec::new(),
            error_code: 0,
        }
    }
}

thread_local! {
    static SERIALIZE_STATE: std::cell::RefCell<SerializeState> =
        std::cell::RefCell::new(SerializeState::default());
}

/// Materialize the thread-local serialization state (embedder `init` hook).
pub fn touch_state() {
    SERIALIZE_STATE.with(|cell| {
        let _ = cell.borrow();
    });
}

fn set_result(bytes: Vec<u8>, status: u32) {
    SERIALIZE_STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.bytes = bytes;
        st.error_code = status;
    });
    abi_state::set_error(status);
}

fn clear_result(status: u32) {
    SERIALIZE_STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.bytes.clear();
        st.error_code = status;
    });
    abi_state::set_error(status);
}

/// Pointer to the thread-local serialization result bytes (`0` when empty;
/// valid until the next inline call).
pub fn result_ptr() -> u32 {
    SERIALIZE_STATE.with(|cell| {
        let st = cell.borrow();
        if st.bytes.is_empty() {
            0
        } else {
            st.bytes.as_ptr() as usize as u32
        }
    })
}

/// Byte length of the thread-local serialization result (`0` when empty).
pub fn result_len() -> u32 {
    SERIALIZE_STATE.with(|cell| cell.borrow().bytes.len() as u32)
}

/// Status code of the last serialization call (`0` after success).
pub fn error_code() -> u32 {
    SERIALIZE_STATE.with(|cell| cell.borrow().error_code)
}

/// Test/embedding accessor (owned copy of the result bytes).
pub fn result_bytes() -> Vec<u8> {
    SERIALIZE_STATE.with(|cell| cell.borrow().bytes.clone())
}

/// Native pointer analogue of [`result_ptr`] for 64-bit Rust callers.
pub fn result_pointer() -> usize {
    SERIALIZE_STATE.with(|cell| {
        let st = cell.borrow();
        if st.bytes.is_empty() {
            0
        } else {
            st.bytes.as_ptr() as usize
        }
    })
}

/// Core of `air_style_inline_serialize_entries`: serialize the current
/// thread-local entry list with [`crate::inline::serialize_entries`] into
/// the result buffer. Returns the typed status (`0` ok; `4` limit / `2`
/// rejected by the serializer) and records it in the error slots.
pub fn serialize_entries_state() -> u32 {
    let entries = abi_state::entries();
    match serialize_entries(&entries) {
        Ok(text) => {
            let bytes = text.into_bytes();
            set_result(bytes, INLINE_OK);
            INLINE_OK
        }
        Err(code) => {
            clear_result(code);
            code
        }
    }
}

/// Clear the serialization result buffer fail-closed (test/embedding helper).
pub fn clear() {
    clear_result(INLINE_ERR_LIMIT);
}
