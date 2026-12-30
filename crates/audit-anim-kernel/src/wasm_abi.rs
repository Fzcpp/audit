//! `air_anim_*` wasm C ABI (12 exports, 0 imports, linear memory only).
//!
//! Exports (namespace ABI v1):
//!   air_anim_abi_version() -> u32 (1)
//!   air_anim_session_new() -> u32 (1-based handle, 0 on failure)
//!   air_anim_session_free(handle) -> u32 (0 ok, 1 invalid handle)
//!   air_anim_input_ensure(bytes: u32) -> *mut u8 (per-namespace thread-local
//!       staging buffer, cap 64 MiB; 0 on cap/alloc failure; pointer valid
//!       until the next `air_anim_input_ensure` or memory.grow)
//!   air_anim_set_side_tables(handle, ptr: *const u32, word_count: u32) -> u32
//!       (non-canonical UST1 v1 stream; 0 ok, 4 invalid stream, 1 bad handle,
//!       2 bad pointer/length)
//!   air_anim_set_keyframes(handle, ptr: *const u32, word_count: u32) -> u32
//!       (KEY1 blob; 0 ok, 5 invalid blob, 1 bad handle, 2 bad pointer/length)
//!   air_anim_sample(handle, time_ms: f64, styles_ptr: *const u32,
//!       style_word_count: u32, tree_ptr: *const u32, node_word_count: u32,
//!       flags: u32) -> u32
//!       (flags bit0 CSS animations, bit1 CSS transitions; with the opt-in
//!        `anim-v2` feature bit2 = `ANC1` context node table and bit3 =
//!        `ANM1` metadata output block after the rows; other bits 0;
//!        styles = 128-word StyleRecord v2 rows, tree = 8-word AnimNodeRows)
//!   air_anim_styles_ptr(handle) -> *const u32 (sampled 128-word rows)
//!   air_anim_styles_count(handle) -> u32 (= node row count)
//!   air_anim_side_tables_ptr(handle) -> *const u32 (non-canonical UST1 stream
//!       with animated shadow/transform overrides; 0 words when none)
//!   air_anim_side_tables_word_count(handle) -> u32
//!   air_anim_last_status(handle) -> u32 (status of the last mutating call)
//!
//! Pointer lifetime: output pointers are valid until the next successful
//! mutating call (`set_side_tables`, `set_keyframes`, `sample`, `session_free`)
//! on that session; JS must rebuild typed views after any call that may grow
//! memory. Session handles live in a thread-local `RefCell` table; staging
//! lives in a thread-local `Vec`, so linking several kernels into one core
//! has no mutable static globals or symbol collisions.

use std::cell::RefCell;

use crate::session::KernelSession;
use crate::{
    STATUS_INVALID_ARGUMENT, STATUS_INVALID_HANDLE, STATUS_OK, MAX_STAGE_BYTES, MAX_UST1_WORDS,
};

thread_local! {
    static SESSIONS: RefCell<Vec<Option<KernelSession>>> = const { RefCell::new(Vec::new()) };
    static STAGING: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Touch the thread-local session/staging state (used by core_embed::init).
pub(crate) fn ensure_thread_local_state() {
    SESSIONS.with(|_| {});
    STAGING.with(|_| {});
}

#[cfg(target_arch = "wasm32")]
fn linear_memory_len() -> usize {
    core::arch::wasm32::memory_size(0) * 65536
}

#[cfg(not(target_arch = "wasm32"))]
fn linear_memory_len() -> usize {
    usize::MAX
}

fn copy_u32_words(ptr: *const u32, count: u32, cap_words: u32) -> Result<Vec<u32>, u32> {
    if count == 0 {
        return Ok(Vec::new());
    }
    if count > cap_words {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    if ptr.is_null() || (ptr as usize) % std::mem::align_of::<u32>() != 0 {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    let count = count as usize;
    let bytes = count.checked_mul(4).ok_or(STATUS_INVALID_ARGUMENT)?;
    let start = ptr as usize;
    let end = start.checked_add(bytes).ok_or(STATUS_INVALID_ARGUMENT)?;
    if end > linear_memory_len() {
        return Err(STATUS_INVALID_ARGUMENT);
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, count) };
    Ok(slice.to_vec())
}

fn with_session<R>(handle: u32, f: impl FnOnce(&mut KernelSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        let index = (handle - 1) as usize;
        let session = table.get_mut(index).and_then(|slot| slot.as_mut())?;
        Some(f(session))
    })
}

fn read_session<R>(handle: u32, f: impl FnOnce(&KernelSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    SESSIONS.with(|cell| {
        let table = cell.borrow();
        let index = (handle - 1) as usize;
        let session = table.get(index).and_then(|slot| slot.as_ref())?;
        Some(f(session))
    })
}

#[no_mangle]
pub extern "C" fn air_anim_abi_version() -> u32 {
    crate::ABI_VERSION
}

#[no_mangle]
pub extern "C" fn air_anim_session_new() -> u32 {
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        for (i, slot) in table.iter_mut().enumerate() {
            if slot.is_none() {
                *slot = Some(KernelSession::new());
                return (i + 1) as u32;
            }
        }
        table.push(Some(KernelSession::new()));
        table.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn air_anim_session_free(handle: u32) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    SESSIONS.with(|cell| {
        let mut table = cell.borrow_mut();
        let index = (handle - 1) as usize;
        match table.get_mut(index) {
            Some(slot) if slot.is_some() => {
                *slot = None;
                STATUS_OK
            }
            _ => STATUS_INVALID_HANDLE,
        }
    })
}

#[no_mangle]
pub extern "C" fn air_anim_input_ensure(bytes: u32) -> *mut u8 {
    if bytes > MAX_STAGE_BYTES {
        return std::ptr::null_mut();
    }
    STAGING.with(|cell| {
        let mut buffer = cell.borrow_mut();
        let want = if bytes == 0 { 1 } else { bytes as usize };
        let cur_len = buffer.len();
        if want > cur_len && buffer.try_reserve(want - cur_len).is_err() {
            return std::ptr::null_mut();
        }
        buffer.resize(bytes as usize, 0);
        buffer.as_mut_ptr()
    })
}

fn report_argument_error(handle: u32, code: u32) -> u32 {
    match with_session(handle, |s| s.record_status(code)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_anim_set_side_tables(handle: u32, ptr: *const u32, word_count: u32) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    let words = match copy_u32_words(ptr, word_count, MAX_UST1_WORDS) {
        Ok(w) => w,
        Err(code) => return report_argument_error(handle, code),
    };
    match with_session(handle, |s| s.set_side_tables_words(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_anim_set_keyframes(handle: u32, ptr: *const u32, word_count: u32) -> u32 {
    const KEY1_MAX_WORDS_U32: u32 = crate::key1::KEY1_MAX_WORDS as u32;
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    let words = match copy_u32_words(ptr, word_count, KEY1_MAX_WORDS_U32) {
        Ok(w) => w,
        Err(code) => return report_argument_error(handle, code),
    };
    match with_session(handle, |s| s.set_keyframes_words(&words)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_anim_sample(
    handle: u32,
    time_ms: f64,
    styles_ptr: *const u32,
    style_word_count: u32,
    tree_ptr: *const u32,
    node_word_count: u32,
    flags: u32,
) -> u32 {
    if handle == 0 {
        return STATUS_INVALID_HANDLE;
    }
    if style_word_count % (crate::style_row::STYLE_STRIDE_WORDS as u32) != 0
        || node_word_count % (crate::tree::ANIM_NODE_STRIDE_U32 as u32) != 0
    {
        return report_argument_error(handle, STATUS_INVALID_ARGUMENT);
    }
    let max_style_words = (16 * 1024 * 1024usize) as u32;
    let max_node_words = (8 * 1024 * 1024usize) as u32;
    let styles = match copy_u32_words(styles_ptr, style_word_count, max_style_words) {
        Ok(w) => w,
        Err(code) => return report_argument_error(handle, code),
    };
    let nodes = match copy_u32_words(tree_ptr, node_word_count, max_node_words) {
        Ok(w) => w,
        Err(code) => return report_argument_error(handle, code),
    };
    match with_session(handle, |s| s.sample(time_ms, &styles, &nodes, flags)) {
        Some(status) => status,
        None => STATUS_INVALID_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_anim_styles_ptr(handle: u32) -> *const u32 {
    read_session(handle, |s| {
        if s.styles_out().is_empty() {
            std::ptr::null()
        } else {
            s.styles_out().as_ptr()
        }
    })
    .unwrap_or(std::ptr::null())
}

#[no_mangle]
pub extern "C" fn air_anim_styles_count(handle: u32) -> u32 {
    read_session(handle, |s| s.styles_count()).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_anim_side_tables_ptr(handle: u32) -> *const u32 {
    read_session(handle, |s| {
        if s.side_tables_out().is_empty() {
            std::ptr::null()
        } else {
            s.side_tables_out().as_ptr()
        }
    })
    .unwrap_or(std::ptr::null())
}

#[no_mangle]
pub extern "C" fn air_anim_side_tables_word_count(handle: u32) -> u32 {
    read_session(handle, |s| s.side_tables_word_count()).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_anim_last_status(handle: u32) -> u32 {
    read_session(handle, |s| s.last_status()).unwrap_or(STATUS_INVALID_HANDLE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::STATUS_SIDE_TABLES_NOT_SET;

    #[test]
    fn session_lifecycle_and_invalid_handles() {
        let handle = air_anim_session_new();
        assert_ne!(handle, 0);
        assert_eq!(air_anim_abi_version(), 1);
        assert_eq!(air_anim_last_status(handle), 0);
        assert_eq!(air_anim_styles_count(handle), 0);
        assert_eq!(air_anim_side_tables_word_count(handle), 0);
        assert!(air_anim_styles_ptr(handle).is_null());
        // sample before set_side_tables -> 3
        let styles = [0u32; 0];
        let nodes = [0u32; 0];
        assert_eq!(
            air_anim_sample(handle, 0.0, styles.as_ptr(), 0, nodes.as_ptr(), 0, 0),
            STATUS_SIDE_TABLES_NOT_SET
        );
        assert_eq!(air_anim_last_status(handle), STATUS_SIDE_TABLES_NOT_SET);
        assert_eq!(air_anim_session_free(handle), 0);
        assert_eq!(air_anim_session_free(handle), STATUS_INVALID_HANDLE);
        assert_eq!(air_anim_last_status(handle), STATUS_INVALID_HANDLE);
        assert_eq!(air_anim_styles_count(0), 0);
        assert_eq!(air_anim_last_status(0), STATUS_INVALID_HANDLE);
    }

    #[test]
    fn input_staging_and_bounds() {
        let ptr = air_anim_input_ensure(16);
        assert!(!ptr.is_null());
        assert!(air_anim_input_ensure(MAX_STAGE_BYTES + 1).is_null());
        // misaligned pointer rejected
        let handle = air_anim_session_new();
        let bad_ptr = 1u32 as *const u32;
        assert_eq!(air_anim_set_keyframes(handle, bad_ptr, 12), STATUS_INVALID_ARGUMENT);
        assert_eq!(air_anim_set_keyframes(handle, std::ptr::null(), 4), STATUS_INVALID_ARGUMENT);
        assert_eq!(air_anim_session_free(handle), 0);
    }

    #[cfg(feature = "anim-v2")]
    #[test]
    fn anim_v2_context_and_metadata_through_wasm_abi() {
        let doc = audit_ust1::Ust1Document {
            style_count: 0,
            strings: Vec::new(),
            tables: audit_ust1::SideTables::default(),
        };
        let doc_bytes = audit_ust1::encode(&doc).unwrap();
        let doc_words: Vec<u32> = doc_bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        let handle = air_anim_session_new();
        let ptr = air_anim_input_ensure(doc_words.len() as u32 * 4);
        assert!(!ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(doc_words.as_ptr(), ptr as *mut u32, doc_words.len());
        }
        assert_eq!(
            air_anim_set_side_tables(handle, ptr as *const u32, doc_words.len() as u32),
            STATUS_OK
        );

        let mut style = [0u32; 128];
        style[75] = 1;
        style[76] = 16.0f32.to_bits();
        style[83] = 1;
        style[84] = 1.0f32.to_bits();
        style[96] = 1.0f32.to_bits();
        style[100] = 1.0f32.to_bits();
        let node = [(-1i32) as u32, 0, 0, 7, 0, 0, 0, 0];
        let ctx = crate::extension::encode_context_table(
            &crate::sample::SampleContext {
                viewport_width: 200.0,
                viewport_height: 100.0,
                ..Default::default()
            },
            &node,
        );
        let style_words = style.len();
        let node_words = ctx.len();
        let base = air_anim_input_ensure(((style_words + node_words) * 4) as u32);
        assert!(!base.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(style.as_ptr(), base as *mut u32, style_words);
            std::ptr::copy_nonoverlapping(
                ctx.as_ptr(),
                (base as *mut u32).add(style_words),
                node_words,
            );
        }
        let flags = crate::session::SAMPLE_FLAG_ANIMATIONS
            | crate::session::SAMPLE_FLAG_CONTEXT
            | crate::session::SAMPLE_FLAG_METADATA;
        let node_ptr = unsafe { (base as *const u32).add(style_words) };
        assert_eq!(
            air_anim_sample(
                handle,
                0.0,
                base as *const u32,
                style_words as u32,
                node_ptr,
                node_words as u32,
                flags,
            ),
            STATUS_OK
        );
        assert_eq!(air_anim_styles_count(handle), 1);
        let out_ptr = air_anim_styles_ptr(handle) as *const u32;
        assert!(!out_ptr.is_null());
        unsafe {
            let meta = std::slice::from_raw_parts(out_ptr.add(128), 16);
            assert_eq!(meta[0], crate::extension::METADATA_MAGIC);
            assert_eq!(meta[1], crate::extension::METADATA_VERSION);
            assert_eq!(meta[3], 1);
        }
        assert_eq!(air_anim_last_status(handle), STATUS_OK);
        assert_eq!(air_anim_session_free(handle), STATUS_OK);
    }
}
